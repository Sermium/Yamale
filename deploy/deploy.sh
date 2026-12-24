#!/usr/bin/env bash
#
# Builds the consoles and puts them, and the nginx rules that serve them, on
# both hosts — then checks the result on the PUBLIC hostname rather than on the
# host it was just written to.
#
# # Why this script exists
#
# There are two web hosts and only one of them is public. Deploying to the wrong
# one succeeds, reports success, changes nothing a visitor can see, and leaves no
# trace that anything is wrong. That has now happened twice:
#
#   * Consoles were deployed to the VM for a day while the funnel served the
#     Pi's month-old copy. Every check passed, because every check asked the VM.
#   * The Pi's REST allow-list drifted a revision behind the VM's and was
#     missing /cosmos/auth/.../accounts/, which every client must read before it
#     can sign. Signing was broken for every public visitor, and it failed as a
#     browser credential dialog — a 401 with a WWW-Authenticate challenge — which
#     looks like a login prompt rather than like a misconfigured gateway.
#
# Both were invisible to any check run against the host being changed. So the
# rule this script enforces is: the last word belongs to the public URL.
#
# # The topology, which is the thing worth remembering
#
#   Pi   (tailnet 100.68.207.17) — nginx :8093 — Tailscale Funnel — PUBLIC
#   VM   (92.4.151.72)           — nginx :443  — yamale.ddns.net
#
# The Pi is behind a mobile network that accepts no inbound connection, which is
# why the funnel exists; the funnel terminates on the Pi, which is why the Pi is
# the public host despite being the one that cannot accept inbound. That
# inversion is the whole trap.
#
# # What is shared and what is not
#
# The visibility gate is shared BY VALUE: it decides what an anonymous reader can
# see, and two hosts answering differently is a security difference nobody
# declared. It is copied byte-for-byte to both.
#
# The server blocks are not shared: the VM terminates TLS through certbot and
# runs the faucet locally; the Pi listens plain on 8093 and proxies the faucet
# over the tailnet. Those are real differences and templating them would produce
# a file neither host wants.
#
# Usage:
#   deploy/deploy.sh              build, deploy, verify
#   deploy/deploy.sh --verify     verify only, change nothing
#   deploy/deploy.sh --no-build   deploy what is already in clients/*/dist

set -euo pipefail

PUBLIC=${YAMALE_PUBLIC:-https://yamale.tail4355e8.ts.net}
PI=${YAMALE_PI:-zubulmuk92@100.68.207.17}
PI_PORT=${YAMALE_PI_PORT:-2222}
PI_KEY=${YAMALE_PI_KEY:-$HOME/.ssh/id_ed25519}
VM=${YAMALE_VM:-ubuntu@92.4.151.72}
VM_KEY=${YAMALE_VM_KEY:-$HOME/.ssh/yamale_oracle}

ROOT=$(cd "$(dirname "$0")/.." && pwd)
SITE=/srv/yamale/site

pi() { ssh -i "$PI_KEY" -p "$PI_PORT" -o ConnectTimeout=30 "$PI" "$@"; }
vm() { ssh -i "$VM_KEY" -o ConnectTimeout=30 "$VM" "$@"; }

build=1
verify_only=0
for arg in "$@"; do
  case "$arg" in
    --no-build) build=0 ;;
    --verify)   verify_only=1 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

# ---------------------------------------------------------------- build

if [ "$verify_only" = 0 ] && [ "$build" = 1 ]; then
  echo "==> building the consoles"
  ( cd "$ROOT/clients" && VITE_CHAIN_ID=yamale-devnet-2 npm run build --workspaces --if-present )
fi

# ---------------------------------------------------------------- deploy

if [ "$verify_only" = 0 ]; then
  echo "==> nginx rules, to both hosts, from the repo"
  # Copied to both because a gate that differs between hosts is a security
  # difference nobody wrote down. nginx -t before the reload: a bad snippet that
  # reaches a reload takes the site down, and a bad snippet that fails the test
  # takes nothing down.
  # yamale-headers.conf has to be INCLUDED from each server block before it does
  # anything — copying it here only puts the file in place, and the check at the
  # end of this script is what tells you whether anybody did the other half:
  #
  #   include /etc/nginx/snippets/yamale-headers.conf;
  #
  # in every server block on both hosts. Not done for you, because a bad header
  # on the only public hostname breaks every console at once and this script
  # should not be the thing that does that unattended.
  #
  # yamale-rpc.conf is the same shape and carries the same warning, with more
  # at stake: it has to REPLACE the `location /api/rpc/` block and the
  # deny-list regex inside yamale-api.conf, and it points at rpcgate on 26659
  # rather than straight at the node. Until both halves are done the deny list
  # is what it has always been — a rule matching a URL path against a method
  # that arrives in a POST body. The checks at the end probe the POST form, so
  # a half-finished install reports itself instead of looking like success.
  for conf in yamale-visibility.conf yamale-apps.conf yamale-cache.conf yamale-headers.conf yamale-rpc.conf; do
    for host in pi vm; do
      $host "sudo cp -n /etc/nginx/snippets/$conf /etc/nginx/snippets/$conf.before-deploy 2>/dev/null || true" </dev/null
      $host "sudo tee /etc/nginx/snippets/$conf >/dev/null" < "$ROOT/deploy/nginx/$conf"
    done
  done
  for host in pi vm; do
    $host 'sudo nginx -t 2>&1 | tail -1 && sudo systemctl reload nginx' </dev/null
  done

  echo "==> the systemd units the hosts actually run"
  # nginx snippets are copied above; the units were not, and a unit only the
  # repository has is a fix nobody is running.
  #
  # yamale-rpcgate.service carried PartOf=yamale-devnet.service, which
  # propagates stop and restart but NEVER start — so restarting the node stopped
  # the gate and left it stopped, and /api/rpc/ answered 502 until somebody
  # noticed. That was diagnosed and fixed in the repository on 2026-09-10. The
  # corrected unit was never installed, so it happened again on 2026-09-17,
  # during the tokenisation-prorata swap, and took every console that reads the
  # chain over RPC down with it.
  #
  # Compared rather than copied: installing a unit implies a daemon-reload and a
  # restart of a service that sits in front of the public RPC, and this script
  # should not do that as a side effect of shipping a stylesheet.
  # deploy/install-rpcgate.sh is the thing that installs it, and it verifies the
  # gate before pointing nginx at it.
  for host in pi vm; do
    want=$(sha256sum < "$ROOT/deploy/systemd/yamale-rpcgate.service" | cut -d' ' -f1)
    got=$($host 'sudo sha256sum /etc/systemd/system/yamale-rpcgate.service 2>/dev/null | cut -d" " -f1' </dev/null)
    if [ "$want" = "$got" ]; then
      printf '    ok   %-3s runs the yamale-rpcgate unit in this repository
' "$host"
    else
      printf '    !!   %-3s yamale-rpcgate.service differs from the repository
' "$host"
      printf '         run: deploy/install-rpcgate.sh %s
' "$host"
      $host 'grep -c "^PartOf=yamale-devnet.service" /etc/systemd/system/yamale-rpcgate.service 2>/dev/null' </dev/null         | grep -q '^0$' || printf '         it still carries PartOf=, so the next node restart takes /api/rpc down.
'
    fi
  done

  echo "==> the site, to both hosts"
  # Through this machine rather than host-to-host: neither host holds a key for
  # the other, and giving one that key to save a hop widens the blast radius of
  # either being compromised for no gain a deploy notices.
  tarball=$(mktemp); trap 'rm -f "$tarball"' EXIT
  ( cd "$ROOT/clients" && bash "$ROOT/deploy/stage-site.sh" "$tarball" )

  # Unpacked beside the live tree and moved into place, rather than extracted
  # over it. tar never deletes, so extracting in place accumulates every bundle
  # ever shipped — the VM was carrying four generations of some of them — and,
  # worse, keeps serving a file the build no longer produces if an index.html
  # ever points back at one. The swap is two renames, so the window in which the
  # site is neither the old tree nor the new one is a fraction of a second, and
  # the previous tree stays on disk as .previous to roll back to.
  for host in pi vm; do
    $host "sudo rm -rf $SITE.incoming && sudo mkdir -p $SITE.incoming && sudo tar -xzf - -C $SITE.incoming" < "$tarball"
    $host "sudo rm -rf $SITE.previous         && sudo mv $SITE $SITE.previous         && sudo mv $SITE.incoming $SITE" </dev/null
  done
fi

# ---------------------------------------------------------------- verify

echo "==> verifying on the public hostname: $PUBLIC"
fail=0
check() { # path, expected code, what it proves
  local code
  # The menu also links apps on their own hostname; those arrive as full URLs.
  local url=$PUBLIC$1
  case $1 in http://*|https://*) url=$1 ;; esac
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 30 "$url" || echo 000)
  if [ "$code" = "$2" ]; then
    printf '    ok   %-3s %-52s %s\n' "$code" "$1" "$3"
  else
    printf '    FAIL %-3s (wanted %s) %-38s %s\n' "$code" "$2" "$1" "$3"
    fail=1
  fi
}

# The site root and the documentation.
for p in / /docs/; do check "$p" 200 ""; done

# Every destination the site's own menu offers, read out of the menu rather than
# listed here. A hard-coded list drifts the wrong way: it goes stale by keeping a
# console that was removed, and it stays green while a console nobody links to
# rots unreachable. Ten of the fourteen were in exactly that state until
# 2026-09-01 — served, working, and reachable only by typing the URL, which is
# why nobody knew the land register existed.
menu_links=$(grep -oE 'class="app-link[^"]*" href="[^"]+"' "$ROOT/clients/site/index.html" \
             | grep -oE 'href="[^"]+"' | sed 's/href=//;s/"//g' | sort -u)
if [ -z "$menu_links" ]; then
  echo "    FAIL could not read any app links out of clients/site/index.html" >&2
  fail=1
fi
for p in $menu_links; do check "$p" 200 "linked from the site menu"; done

# A path each router knows and the filesystem does not. This is the check that
# would have caught /rwa/ answering 404 on every route but its own root.
check /rwa/holdings        200 "rwa deep link"
check /explorer/blocks     200 "explorer deep link"
check /wallet/faucet       200 "wallet deep link"
check /safe/proposals      200 "safe deep link"

# The node, and the endpoints a client must read before it can sign anything.
# These are the ones whose absence produces a credential dialog rather than an
# error, so they are checked by code and not by eye.
check /api/rpc/status                                            200 "node reachable"
check /api/rest/cosmos/auth/v1beta1/accounts/yml1rxtapcknmh58vngn5xmkm4rd7zf4knpuwa6szg 200 "signing possible"
check /api/rest/cosmos/feegrant/v1beta1/allowances/yml1rxtapcknmh58vngn5xmkm4rd7zf4knpuwa6szg 200 "fee sponsorship visible"
# The governance console reads this on load. Gated, it answers 401 with a
# WWW-Authenticate challenge and the browser puts a credential dialog on a page
# that has no login — which reads as "I need a password", not as "a path is
# missing from the allowlist".
check /api/rest/cosmos/auth/v1beta1/module_accounts               200 "governance authority readable"
check /api/rest/yamale/blockchain/tokenisation/v1/params         200 "offerings readable"
check /api/rest/yamale/blockchain/oracle/v1/params               200 "rates readable"

check /api/rest/yamale/blockchain/land/v1/params                 200 "title register readable"
check /api/rest/yamale/blockchain/paymsg/v1/params               200 "payment policy readable"

# And the gate still closed where it is meant to be. A deploy that quietly
# opens everything passes every check above.
#
# payment_record is the one line here that is a policy statement rather than an
# oversight: land title is public everywhere and a register of licensed
# institutions is a list regulators publish, but a bank statement is neither.
check /api/rest/yamale/blockchain/paymsg/v1/payment_record        401 "payment records still supervised"
check /api/rest/yamale/blockchain/netting/v1/params               401 "netting still supervised"
check /api/rpc/net_info                                           403 "peer map still refused"

# The security headers, which neither host sent at all until 2026-09-05.
#
# Checked by name rather than by counting: a snippet copied into place but never
# included from the server block leaves every one of these absent, and the copy
# above succeeds either way.
echo "==> security headers"
# Probed on three URL shapes, not one, because add_header REPLACES rather than
# merges: any location that sets a header of its own drops everything the server
# block set. yamale-cache.conf sets Cache-Control in an exact "/" location and in
# two regexes covering every bundle and every .html, so those responses lose the
# security headers unless that snippet carries them too. /keys/ matches none of
# those locations — probing only /keys/, as this did, reports a site whose home
# page and every script go out with no CSP as fully deployed.
# The href carries the app prefix — /explorer/assets/..., not /assets/... — and
# the bare form 404s, which reports as "no headers" and looks like the include
# is missing rather than like the probe is wrong.
hashed=$(curl -s --max-time 30 "$PUBLIC/explorer/" | grep -oE '"/[a-z]+/assets/index-[A-Za-z0-9_-]+\.js"' | tr -d '"' | head -1)
for probe in "/keys/:a path with no location of its own" \
             "/:the exact-match location" \
             "${hashed:-/explorer/index.html}:a hashed bundle"; do
  url=${probe%%:*}; what=${probe#*:}
  hdrs=$(curl -sI --max-time 30 "$PUBLIC$url" || true)
  missing=""
  for h in Strict-Transport-Security X-Content-Type-Options X-Frame-Options Referrer-Policy Content-Security-Policy; do
    printf '%s' "$hdrs" | grep -qi "^$h:" || missing="$missing $h"
  done
  if [ -z "$missing" ]; then
    printf '    ok   %-34s %s\n' "$url" "$what"
  else
    printf '    !!   %-34s missing:%s\n' "$url" "$missing"
    printf '         %s — is yamale-headers.conf included from the block serving it?\n' "$what"
  fi
done

# The shared stylesheet, by CONTENT rather than by status code.
#
# Every check above asks whether a path answers. /yamale.css answered 200 for
# weeks while the file behind it was 282 lines against a repository carrying
# 472 — no INFORMATION DESIGN block, so every console linking it rendered its
# KPI markup with no .y-kpi rules at all and its eyebrows in an undefined
# colour. A 200 is not a statement about which version was served, and this is
# the file whose staleness is least visible: the page still renders, just
# wrongly, and only against the current design.
#
# Compared against clients/site/yamale.css because that is the file stage-site.sh
# publishes AS /yamale.css. clients/shared/yamale.css is the canonical one, and
# clients/site/theme.test.js is what keeps the two equal — checking the wrong one
# here reported a stale host on the very deploy that fixed it, because the two
# files differ in line endings alone in a Windows checkout.
#
# Carriage returns are stripped from both sides for the same reason: .gitattributes
# pins some client directories to eol=lf and not others, so the same content
# hashes differently depending on where it was checked out, and a deploy check
# that fails on a checkout artefact is a check people learn to ignore.
#
# Five more consoles INLINE their own copy of the same file. Those cannot drift
# on the host, only in the repository, which is what clients/*/theme.test.js
# checks. This is the other half of that guard.
echo "==> the shared stylesheet is the one in the repository"
want=$(tr -d '' < "$ROOT/clients/site/yamale.css" | sha256sum | cut -d' ' -f1)
got=$(curl -s --max-time 30 "$PUBLIC/yamale.css" | tr -d '' | sha256sum | cut -d' ' -f1)
if [ "$want" = "$got" ]; then
  printf '    ok   /yamale.css matches clients/site/yamale.css
'
else
  printf '    FAIL /yamale.css is not the file in this repository
'
  printf '         served  %s (%s lines)
' "${got:0:16}"          "$(curl -s --max-time 30 "$PUBLIC/yamale.css" | wc -l)"
  printf '         repo    %s (%s lines)
' "${want:0:16}"          "$(wc -l < "$ROOT/clients/site/yamale.css")"
  printf '         every console that LINKS it is rendering against the served one.
'
  fail=1
fi

# The RPC method gate, checked in the form the bypass actually takes.
#
# Every one of these answered in full on the live funnel on 2026-09-05 while
# its GET form returned 403, because the nginx deny list matches on the URL
# PATH and CometBFT takes the method in the POST BODY. A path regex cannot fix
# that, which is why /api/rpc/ points at tools/rpcgate rather than straight at
# the node -- and why this checks the POST form and nothing else.
echo "==> the RPC method gate"

rpc_answers() {
  curl -s --max-time 30 -X POST "$PUBLIC/api/rpc/" -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$1\",\"params\":{}}" 2>/dev/null | grep -q '"result"'
}

for m in net_info dump_consensus_state consensus_state unconfirmed_txs broadcast_tx_commit; do
  if rpc_answers "$m"; then
    printf '    !!   %s ANSWERED over POST -- the gate is not in front of the node\n' "$m"
  else
    printf '    ok   %s refused over POST\n' "$m"
  fi
done

# And the four the consoles actually reach for still work, or this is an outage
# rather than a gate. abci_query, block, status and tx_search are the paths
# found in clients/.
for m in status block; do
  if rpc_answers "$m"; then
    printf '    ok   %s still answers\n' "$m"
  else
    printf '    !!   %s refused -- the gate is too tight and every console is broken\n' "$m"
  fi
done

# abci_query reaching a module that is closed on REST is a separate question
# from the method gate: a disclosure decision rather than a bug. Checked so the
# answer changes deliberately instead of drifting.
echo "==> what abci_query still reaches"
if curl -s --max-time 30 -X POST "$PUBLIC/api/rpc/" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"abci_query","params":{"path":"/blockchain.paymsg.v1.Query/ListPaymentRecord","data":""}}' \
  2>/dev/null | grep -q '"code":0'; then
  printf '    --   payment records readable through abci_query despite the REST gate\n'
  printf '         a path allow-list on abci_query is the remaining half; see docs/scope/gaps.md\n'
else
  printf '    ok   payment records refused on the RPC too\n'
fi

# The bundle the public actually gets is the bundle just built. Everything above
# can pass against a month-old copy of the site.
echo "==> bundle identity"
for app in app explorer wallet safe rwa; do
  local_js=$(ls "$ROOT/clients/$app/dist/assets/"index-*.js 2>/dev/null | head -1 | sed 's|.*/||')
  live_js=$(curl -s --max-time 30 "$PUBLIC/$app/" | grep -oE 'index-[A-Za-z0-9_-]+\.js' | head -1)
  if [ -z "$local_js" ]; then
    printf '    --   %-10s no local build to compare\n' "$app"
  elif [ "$local_js" = "$live_js" ]; then
    printf '    ok   %-10s %s\n' "$app" "$live_js"
  else
    printf '    FAIL %-10s live=%s built=%s\n' "$app" "${live_js:-none}" "$local_js"
    fail=1
  fi
done

if [ "$fail" != 0 ]; then
  echo
  echo "the public hostname does not serve what this repo builds." >&2
  exit 1
fi
echo "==> public hostname serves what this repo builds"
