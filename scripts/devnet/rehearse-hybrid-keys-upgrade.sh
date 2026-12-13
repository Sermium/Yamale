#!/usr/bin/env bash
# The hybrid-viewing-keys upgrade, end to end, on a local chain, before devnet-2.
#
#   OLD=$SCRATCH/blockchaind-old.exe NEW=$SCRATCH/blockchaind.exe \
#     scripts/devnet/rehearse-hybrid-keys-upgrade.sh
#
# OLD is built from the commit before post-quantum step 2 (7916571^), which is
# what devnet-2 runs in substance: x/alias viewing keys with no hybrid field.
# The old chain registers a classical viewing key, so the upgrade meets a store
# that holds one, as devnet-2's may; then the new binary reads it back, accepts
# a hybrid key whose X25519 half is its classical key, and refuses one whose
# halves come from different seeds.
#
# The keys are the hybrid vector's (testdata/vectors/confidentiality-hybrid.json),
# public halves only.
#
# Run from the repository root. It builds a FRESH local devnet (init-local-devnet.sh
# wipes .devnet/local) and leaves the upgraded node running; stop it with:
# kill "$(cat .devnet/local/node.pid)".
set -euo pipefail
OLD=${OLD:?the binary before hybrid viewing keys}; NEW=${NEW:?the binary with hybrid-viewing-keys}
HOME_DIR=.devnet/local/node; CHAIN=yamale-local-1; NODE=tcp://127.0.0.1:26957; KEYRING=test
NAME=hybrid-viewing-keys
HERE=$(cd "$(dirname "$0")" && pwd)
LOG=.devnet/local/node.log; PIDFILE=.devnet/local/node.pid
VEC=testdata/vectors/confidentiality-hybrid.json

say()  { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
ok()   { printf '  \033[32mok\033[0m   %s\n' "$*"; }
die()  {
  printf '  \033[31mFAIL\033[0m %s\n' "$1"
  if [ -n "${2:-}" ]; then
    printf '       the chain said:\n'
    printf '%s\n' "$2" | head -n 20 | cut -c1-400 | sed 's/^/         /'
  fi
  exit 1
}
jget() { grep -oE "\"$1\":[[:space:]]*\"[^\"]*\"" | head -1 | cut -d'"' -f4 || true; }
height() {  # $1 binary
  "$1" status --node "$NODE" 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).sync_info.latest_block_height))}catch(e){process.stdout.write("0")}})' 2>/dev/null || echo 0
}
GASARGS="--keyring-backend $KEYRING --home $HOME_DIR --chain-id $CHAIN --node $NODE --gas auto --gas-adjustment 1.5 -y"
# Broadcast a transaction and wait for the block's verdict; code 0 is only CheckTx.
tx_ok() {  # $1 binary, rest: tx args
  local bin=$1 out hash res code; shift
  out=$("$bin" tx "$@" $GASARGS -o json 2>&1) || die "tx $1 $2 refused" "$out"
  hash=$(printf '%s' "$out" | jget txhash)
  [ -n "$hash" ] || die "tx $1 $2 returned no hash" "$out"
  for _ in $(seq 1 20); do
    res=$("$bin" query tx "$hash" --home "$HOME_DIR" --node "$NODE" -o json 2>/dev/null || true)
    code=$(printf '%s' "$res" | grep -oE '"code":[[:space:]]*[0-9]+' | head -1 | grep -oE '[0-9]+$' || true)
    if [ -n "$code" ]; then
      [ "$code" = 0 ] && { TX_RESULT=$res; return 0; }
      die "tx $1 $2 failed in its block" "$res"
    fi
    sleep 1
  done
  die "tx $1 $2 not in a block after 20 s" "$out"
}
await_proposal() {  # $1 binary, $2 id
  local st
  for _ in $(seq 1 60); do
    st=$("$1" query gov proposal "$2" --home "$HOME_DIR" --node "$NODE" -o json 2>/dev/null | jget status || true)
    case "$st" in PROPOSAL_STATUS_PASSED|PROPOSAL_STATUS_REJECTED|PROPOSAL_STATUS_FAILED) echo "$st"; return 0 ;; esac
    sleep 2
  done
  echo "timeout:$st"
}
last_proposal() {
  "$1" query gov proposals --home "$HOME_DIR" --node "$NODE" -o json 2>/dev/null \
    | grep -oE '"id":[[:space:]]*"[0-9]+"' | tail -1 | cut -d'"' -f4 || true
}
gov_pass() {  # $1 binary, $2 title, $3 message JSON
  local bin=$1 file=.devnet/local/.proposal.json before st
  cat > "$file" <<JSON
{"messages":[$3],"metadata":"","deposit":"$DEPOSIT","title":"$2","summary":"$2 (local rehearsal)","expedited":false}
JSON
  before=$(last_proposal "$bin")
  tx_ok "$bin" gov submit-proposal "$file" --from validator
  PROP=""
  for _ in $(seq 1 10); do
    PROP=$(last_proposal "$bin")
    [ -n "$PROP" ] && [ "$PROP" != "$before" ] && break
    PROP=""; sleep 1
  done
  [ -n "$PROP" ] || die "the proposal did not appear"
  tx_ok "$bin" gov vote "$PROP" yes --from validator
  st=$(await_proposal "$bin" "$PROP")
  [ "$st" = PROPOSAL_STATUS_PASSED ] || die "proposal $PROP ended $st"
}
Q="--home $HOME_DIR --node $NODE -o json"
vec() { node -e 'const v=require("./'"$VEC"'").payload_envelope[0];const [list,i,f]=process.argv.slice(1);process.stdout.write(v[list][+i][f])' "$@"; }
keys_of() { "$1" query alias viewing-keys "$2" $Q 2>&1 | tr -d '\n'; }

if (echo > /dev/tcp/127.0.0.1/26957) 2>/dev/null; then
  echo "port 26957 is already in use; stop that node first" >&2
  exit 1
fi

# Public halves from the vector: a classical key, a hybrid key with its own
# classical half, and a second hybrid key from another seed for the mismatch.
CLASSICAL=$(vec readers 2 public_key_hex)
HYB_PK=$(vec readers 0 public_key_hex); HYB_XW=$(vec readers 0 xwing_public_key_hex)
OTHER_XW=$(vec readers 1 xwing_public_key_hex)
[ ${#CLASSICAL} = 64 ] && [ ${#HYB_PK} = 64 ] && [ ${#HYB_XW} = 2432 ] && [ ${#OTHER_XW} = 2432 ] \
  || die "the vector's keys are not the expected sizes"
[ "${HYB_XW: -64}" = "$HYB_PK" ] || die "the vector's hybrid key does not end in its classical key"

# ---------------------------------------------------------------------------
say "1  a fresh devnet on the OLD binary"
INIT_OUT=$(BIN="$OLD" "$HERE/init-local-devnet.sh" 2>&1) || { printf '%s\n' "$INIT_OUT" | tail -n 30; die "init-local-devnet.sh failed"; }
printf '%s\n' "$INIT_OUT" | tail -n 4
DEPOSIT=2000uyml
GOV=$("$OLD" query auth module-account gov $Q 2>/dev/null | grep -oE 'yml1[0-9a-z]{38,}' | head -1 || true)
[ -n "$GOV" ] || die "could not read the gov module account"
ok "gov module account $GOV"
if "$OLD" tx alias register-viewing-key --help 2>&1 | grep -q xwing-public-key; then die "OLD already knows --xwing-public-key; it is not the pre-hybrid binary"; fi
ok "OLD has no --xwing-public-key flag"

# ---------------------------------------------------------------------------
say "2  a classical viewing key registered on the OLD binary"
CUSTOMER=$("$OLD" keys show customer -a --keyring-backend $KEYRING --home $HOME_DIR)
BANKCO=$("$OLD" keys show bankco -a --keyring-backend $KEYRING --home $HOME_DIR)
tx_ok "$OLD" alias register-viewing-key "$CLASSICAL" --from customer
keys_of "$OLD" "$CUSTOMER" | grep -q '"public_key"' || die "the classical key does not read back" "$(keys_of "$OLD" "$CUSTOMER")"
ok "customer $CUSTOMER holds a classical viewing key"

# ---------------------------------------------------------------------------
say "3  schedule $NAME by governance"
H=$(height "$OLD"); PLAN=$((H + 40))
ok "height $H, plan at $PLAN"
gov_pass "$OLD" "Upgrade $NAME" "{\"@type\":\"/cosmos.upgrade.v1beta1.MsgSoftwareUpgrade\",\"authority\":\"$GOV\",\"plan\":{\"name\":\"$NAME\",\"height\":\"$PLAN\",\"info\":\"\"}}"
ok "proposal $PROP passed"
PLANQ=$("$OLD" query upgrade plan $Q 2>&1 || true)
printf '%s' "$PLANQ" | grep -q "$NAME" || die "the plan is not scheduled" "$PLANQ"
ok "plan scheduled"

# ---------------------------------------------------------------------------
say "4  wait for the halt at $PLAN"
halted=""
for _ in $(seq 1 150); do
  if grep -q "UPGRADE \"$NAME\" NEEDED at height: $PLAN" "$LOG" 2>/dev/null; then halted=1; break; fi
  sleep 2
done
[ -n "$halted" ] || { tail -n 20 "$LOG" | cut -c1-300; die "the node did not halt for $NAME at $PLAN"; }
sleep 3
kill "$(cat "$PIDFILE")" 2>/dev/null || true
sleep 3
ok "halted at $PLAN; old node stopped"

# ---------------------------------------------------------------------------
say "5  restart on the NEW binary"
nohup "$NEW" start --home "$HOME_DIR" --minimum-gas-prices 0uyml > "$LOG" 2>&1 &
echo $! > "$PIDFILE"
h=0
for _ in $(seq 1 90); do
  h=$(height "$NEW"); case "$h" in ''|*[!0-9]*) h=0 ;; esac
  [ "$h" -gt "$PLAN" ] && break
  sleep 1
done
[ "$h" -gt "$PLAN" ] || { grep -iE "panic|error|upgrade" "$LOG" | tail -n 15 | cut -c1-400; die "the new binary did not pass $PLAN (height $h)"; }
ok "height $h, past the plan at $PLAN"

# ---------------------------------------------------------------------------
say "6  what the upgrade did"
AP=$("$NEW" query upgrade applied "$NAME" $Q 2>&1 || true)
printf '%s' "$AP" | grep -qE "\"height\":[[:space:]]*\"?$PLAN\"?" || die "the upgrade was not applied at $PLAN" "$AP"
ok "applied at $PLAN"
grep -q "viewing keys may now carry their post-quantum hybrid form" "$LOG" || die "the handler's log line is missing"
grep -q "1 stored viewing key(s) checked" "$LOG" || die "the handler did not check the one stored key"
ok "the handler logged its arrival and checked the one stored key"
K=$(keys_of "$NEW" "$CUSTOMER")
printf '%s' "$K" | grep -q '"public_key"' || die "the classical key does not read back after the upgrade" "$K"
if printf '%s' "$K" | grep -q '"xwing_public_key":[[:space:]]*"[^"]'; then die "the classical key arrived with a hybrid half" "$K"; fi
ok "the classical key reads back, still classical"

# ---------------------------------------------------------------------------
say "7  a hybrid key accepted, a mismatched one refused"
tx_ok "$NEW" alias register-viewing-key "$HYB_PK" --xwing-public-key "$HYB_XW" --from bankco
K=$(keys_of "$NEW" "$BANKCO")
printf '%s' "$K" | grep -q '"xwing_public_key":[[:space:]]*"[^"]' || die "the hybrid half does not read back" "$K"
printf '%s' "$TX_RESULT" | grep -q '"hybrid"' || die "the registration event does not say hybrid" "$TX_RESULT"
ok "bankco $BANKCO holds a hybrid viewing key"
OUT=$("$NEW" tx alias register-viewing-key "$CLASSICAL" --xwing-public-key "$OTHER_XW" --from customer $GASARGS -o json 2>&1 || true)
printf '%s' "$OUT" | grep -q "X25519 half of the hybrid viewing key must be the classical viewing key" \
  || die "a hybrid key from another seed was not refused for its halves" "$OUT"
ok "a hybrid key whose X25519 half is another key is refused"
K=$(keys_of "$NEW" "$CUSTOMER")
if printf '%s' "$K" | grep -q '"xwing_public_key":[[:space:]]*"[^"]'; then die "the refused key was stored" "$K"; fi
ok "and nothing was stored for it"

echo
echo "rehearsal passed"
