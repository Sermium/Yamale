package app

import (
	"context"
	"errors"
	"fmt"
	"slices"

	"cosmossdk.io/collections"
	storetypes "cosmossdk.io/store/types"
	upgradetypes "cosmossdk.io/x/upgrade/types"
	sdk "github.com/cosmos/cosmos-sdk/types"
	"github.com/cosmos/cosmos-sdk/types/module"

	"yamale/blockchain/pqsig"
	aliastypes "yamale/blockchain/x/alias/types"
	constitutiontypes "yamale/blockchain/x/constitution/types"
	nettingtypes "yamale/blockchain/x/netting/types"
)

// Coordinated upgrades.
//
// A chain that has never performed one discovers whether its upgrade path works
// at the worst possible moment: with validators halted at a height, a
// deadline, and no way to test. Registering the mechanism before it is needed —
// and testing it — is the point of this file existing while the list below is
// short.
//
// Adding an upgrade means appending to `upgrades` and nothing else. The wiring
// that follows reads the list.

// Upgrade is one named, planned migration.
type Upgrade struct {
	// Name is what a governance proposal refers to. It must never change once
	// proposed: the plan is matched by name, and a mismatch halts every node.
	Name string

	// StoreUpgrades declares stores added, renamed or deleted by this upgrade.
	// The store loader applies these before any module migration runs, so a
	// module whose store is new can read its own keys.
	StoreUpgrades storetypes.StoreUpgrades

	// Handler runs the module migrations and anything else the upgrade needs.
	// A nil handler means "run the standard module migrations and nothing
	// more", which is the common case.
	Handler func(ctx sdk.Context, app *App, fromVM module.VersionMap) (module.VersionMap, error)
}

// upgrades is every upgrade this binary knows how to perform.
//
// The machinery is exercised beyond this list too: app/upgrades_test.go
// registers a synthetic upgrade and drives it end to end, so the path is known
// to work rather than assumed to.
//
// The list is concatenated with `profileUpgrades` rather than written out whole,
// because an upgrade that adds a module's store can only be declared by a binary
// that actually links that module. x/herd and x/syndicate are absent from the
// settlement profile; declaring their stores here unconditionally would compile
// — the types packages exist in every profile — and would then have a settlement
// binary add two stores no module ever reads, while RunMigrations looked for
// modules that are not in its manager. See profile_upgrades_on.go for the half
// that exists when they are linked, and profile_upgrades_off.go for the other.
var upgrades = slices.Concat([]Upgrade{
	{
		// x/alias identifiers gained a country prefix, so the module's
		// migration retires every identifier issued before there was a
		// jurisdiction to check a prefix against. No store is added or removed:
		// the jurisdiction registry lives under new key prefixes inside the
		// module's existing store.
		//
		// The handler is nil, which runs the standard module migrations and
		// nothing else. That is the whole of this upgrade — a handler that
		// seeded jurisdictions here would be inventing perimeters no
		// participant attested to.
		Name: "jurisdiction",
	},
	{
		// x/constitution is a new module with a new store, and a chain that
		// already holds value cannot simply grow one: the store has to be added
		// before any module migration runs, and the settlement has to be
		// written before x/enforcement is next asked to check itself against it.
		//
		// The handler adopts the four enforcement parameters in force rather
		// than choosing them, because they are what this chain already decided
		// and rewriting them here would be an amendment with no delay and no
		// ratification behind it. The concentration ceilings have no equivalent
		// to adopt — nothing on a running chain implies them — so they arrive at
		// the shipped defaults, and the first thing governance should do after
		// this upgrade is amend them deliberately. The upgrade fails loudly if
		// the result is not a settlement the chain can enforce, which is the
		// correct outcome: better a halted upgrade than a constitution nobody
		// read.
		Name:          "constitution",
		StoreUpgrades: storetypes.StoreUpgrades{Added: []string{constitutiontypes.StoreKey}},
		Handler: func(ctx sdk.Context, app *App, fromVM module.VersionMap) (module.VersionMap, error) {
			params, err := app.EnforcementKeeper.Params.Get(ctx)
			if err != nil {
				return nil, fmt.Errorf("reading the enforcement parameters to adopt: %w", err)
			}

			invariants := constitutiontypes.DefaultInvariants()
			invariants.EnforcementThresholdBps = params.ThresholdBps
			invariants.EnforcementRecoveryDestination = params.RecoveryDestination
			invariants.EnforcementVotingPeriodBlocks = params.VotingPeriodBlocks
			invariants.EnforcementProvisionalFreezeBlocks = params.ProvisionalFreezeBlocks

			genesis := constitutiontypes.DefaultGenesis()
			genesis.Invariants = invariants
			if err := app.ConstitutionKeeper.InitGenesis(ctx, *genesis); err != nil {
				return nil, fmt.Errorf("adopting a constitution from the parameters in force: %w", err)
			}

			return app.ModuleManager.RunMigrations(ctx, app.Configurator(), fromVM)
		},
	},
	{
		// Two changes that ship together because they are one halt.
		//
		// x/netting is a new module with a new store, so the store has to be
		// added before any module migration runs. Its own InitGenesis then
		// arrives through the standard migration path, which is why there is no
		// hand-written state here.
		//
		// x/alias gained role grants, and those live under new key prefixes
		// inside the module's existing store — no store to add, no migration to
		// run, because a chain with no grants recorded is the correct starting
		// state and an upgrade that invented some would be granting authority
		// nobody voted for.
		//
		// The handler exists for the two assertions below rather than for any
		// state it writes.
		Name:          "netting-and-perimeter",
		StoreUpgrades: storetypes.StoreUpgrades{Added: []string{nettingtypes.StoreKey}},
		Handler: func(ctx sdk.Context, app *App, fromVM module.VersionMap) (module.VersionMap, error) {
			vm, err := app.ModuleManager.RunMigrations(ctx, app.Configurator(), fromVM)
			if err != nil {
				return nil, err
			}

			// Netting must arrive switched off. A netting cycle length is a
			// divisor in an end blocker, and a window that opens on a chain
			// where nobody has posted a reserve collects obligations it cannot
			// settle. Off is the shipped default; asserted here so it is a
			// decision this upgrade made rather than one it inherited, and so a
			// future change to DefaultParams cannot quietly switch netting on
			// for a chain in the middle of an upgrade.
			params, err := app.NettingKeeper.Params.Get(ctx)
			if err != nil {
				return nil, fmt.Errorf("reading the netting parameters this upgrade just wrote: %w", err)
			}
			if params.CycleBlocks != 0 {
				return nil, fmt.Errorf(
					"netting arrived with cycle_blocks=%d; it must arrive switched off and be "+
						"enabled by a deliberate governance proposal once participants have "+
						"posted reserves", params.CycleBlocks)
			}

			// Said out loud, in every validator's log, at the moment it becomes
			// true. From this height every authority action in x/land,
			// x/enforcement, x/stablecoin and x/paymsg is checked against a
			// jurisdictional grant — and this chain has none, so those actions
			// refuse until governance makes some. That is the perimeter working
			// as specified, and it is also the kind of change that gets
			// diagnosed as a broken node three days later by somebody who was
			// not in the room.
			ctx.Logger().Info(
				"the jurisdictional perimeter is now enforced",
				"consequence", "authority actions in land, enforcement, stablecoin and paymsg "+
					"refuse until governance grants a role covering the target's country, and "+
					"until each target account has a jurisdiction recorded",
				"next", "MsgGrantRole by governance, and MsgSetJurisdiction per account",
			)

			return vm, nil
		},
	},
	{
		// Two roles that existed and conferred nothing now confer something, and
		// two authorities that were parameters become grants. They ship as one
		// upgrade because they are one halt and because the second half cannot be
		// done without the first: the emergency authority's replacement is a grant
		// of ROLE_ENFORCEMENT_AUTHORITY, and that role only became usable by an
		// office in this same change.
		//
		// No store is added or removed. Both modules' migrations work inside their
		// existing stores: x/alias 2-to-3 turns the foundation_administrators
		// parameter into chain-wide grants, and x/enforcement 1-to-2 rewrites its
		// parameters without the retired emergency_authority.
		//
		// The handler exists for the half x/enforcement cannot do for itself.
		// Grants live in x/alias and x/enforcement has no edge into it —
		// deliberately, so the perimeter cannot be widened from inside the module
		// it constrains — so the address that held emergency_authority is read
		// here, BEFORE the module migrations discard it, and written as a grant
		// afterwards.
		Name: "roles-that-do-something",
		Handler: func(ctx sdk.Context, app *App, fromVM module.VersionMap) (module.VersionMap, error) {
			// Read first. After RunMigrations the parameter is gone from the
			// store, and the whole reason this is read as raw bytes rather than
			// off the struct is that a reserved field decodes to nothing with no
			// error at all — see x/internal/legacyparams.
			emergencyAuthority, hadEmergencyAuthority, err := app.EnforcementKeeper.LegacyEmergencyAuthority(ctx)
			if err != nil {
				return nil, fmt.Errorf("reading the emergency authority this upgrade has to carry across: %w", err)
			}

			vm, err := app.ModuleManager.RunMigrations(ctx, app.Configurator(), fromVM)
			if err != nil {
				return nil, err
			}

			if hadEmergencyAuthority {
				// Chain-wide, and that is the honest reading of what the
				// parameter was rather than a preference. emergency_authority had
				// no territorial limit: it could freeze any account on this
				// chain. Granting a country scope here would be this upgrade
				// deciding to narrow an authority nobody voted to narrow, and
				// deciding which country on top of it. Governance can revoke this
				// grant and issue country ones the moment it wants to; an upgrade
				// that silently removed the emergency path is not something
				// anybody can undo before they notice.
				//
				// It is worth being plain that this is a widening in one respect,
				// because collapsing two mechanisms into one always is. Holding
				// ROLE_ENFORCEMENT_AUTHORITY also lets this account open an
				// ordinary case, including a seizure accusation, which
				// emergency_authority could not do. What it does not let it do is
				// decide one: a seizure still needs two thirds of bonded voting
				// power, and this account has no vote unless it is also a
				// validator.
				grant := aliastypes.RoleGrant{
					Holder:       emergencyAuthority,
					Role:         aliastypes.ROLE_ENFORCEMENT_AUTHORITY,
					Jurisdiction: aliastypes.ChainWide,
					// Attributed to governance, because governance set the
					// parameter. Attributing it to the upgrade would lose the one
					// fact granted_by exists to record.
					GrantedBy:       app.AliasKeeper.GetAuthority(),
					GrantedAtHeight: ctx.BlockHeight(),
				}
				if err := app.AliasKeeper.GrantForUpgrade(ctx, grant); err != nil {
					return nil, fmt.Errorf(
						"carrying the emergency authority %s across as a role grant: %w", emergencyAuthority, err)
				}
				ctx.Logger().Info(
					"the emergency authority is a role grant now",
					"holder", emergencyAuthority,
					"role", aliastypes.RoleName(grant.Role),
					"jurisdiction", grant.Jurisdiction,
					"note", "chain-wide because the parameter it replaces had no territorial limit; "+
						"governance can revoke it and grant country scopes instead",
				)
			}

			// Said out loud, in every validator's log, at the moment it becomes
			// true. Both of these change who may send a message that already
			// exists, which is the kind of change that gets diagnosed as a broken
			// node three days later by somebody who was not in the room.
			ctx.Logger().Info(
				"two roles that conferred nothing now confer something",
				"supervisor", "a holder of ROLE_SUPERVISOR covering a country is entitled to be a viewing-key "+
					"recipient for payloads settling there, and a country's appointed regulator must now hold that role",
				"enforcement", "a holder of ROLE_ENFORCEMENT_AUTHORITY may open a case and freeze in an emergency "+
					"without being a bonded validator; the validator set still decides every case",
				"administrators", "appointing a foundation administrator is MsgGrantRole with "+
					"ROLE_FOUNDATION_ADMINISTRATOR and the chain-wide scope, and the holder must be an x/group account",
			)

			return vm, nil
		},
	},
	{
		// x/tokenisation could not pay anybody and could not be exited.
		//
		// Five defects, four of which lost money silently and none of which any
		// test had ever exercised, because the sale pipeline had no test at all.
		// The two that matter here changed behaviour rather than state, which is
		// why they need an upgrade and not a migration: every validator has to
		// start applying the new rules at the same height, or they disagree
		// about what a block did.
		//
		//   - SendRestrictionFn is registered now, so a share transfer settles
		//     both sides. It was written and referenced nowhere, so no transfer
		//     ever settled and every holder's entitlement read zero however much
		//     the vault held.
		//   - Fractionalise seeds the first holder's position, so somebody who
		//     never transfers is not treated as a newcomer on the way out and
		//     paid nothing for the whole life of the vehicle.
		//   - AttestSale checks that the attestor is appointed. Any address
		//     could attest, so a sponsor met any threshold with fresh keys and
		//     the one guard between a shareholder and a falsified sale price was
		//     decorative.
		//   - MsgFinaliseSale exists, so an asset can reach REALISED and Redeem
		//     can succeed. Without it every fractionalised vehicle was a one-way
		//     door.
		//   - DisputeSale's refusal after the window said the window was open.
		//
		// No store changes and no state migration. What is NOT fixed by this
		// upgrade is worth stating: a vehicle fractionalised BEFORE it has no
		// seeded positions, and income already paid into its vault stays owed to
		// nobody. Reconstructing who held what across funding events that were
		// never recorded is not something a handler can honestly do, so the
		// pre-existing vehicle on this chain keeps its stranded balance and the
		// demonstration uses one minted after this height.
		Name: "income-that-arrives",
		Handler: func(ctx sdk.Context, app *App, fromVM module.VersionMap) (module.VersionMap, error) {
			vm, err := app.ModuleManager.RunMigrations(ctx, app.Configurator(), fromVM)
			if err != nil {
				return nil, err
			}
			ctx.Logger().Info(
				"x/tokenisation can pay its shareholders now",
				"settlement", "a share transfer settles both sides; before this, no transfer settled and "+
					"every entitlement read zero however much the vault held",
				"issuance", "the first holder gets a position at issuance rather than at the index "+
					"prevailing when they finally move",
				"attestation", "an attestor must be appointed by governance; before this any address could attest",
				"exit", "MsgFinaliseSale opens redemption, which nothing could reach before",
				"note", "vehicles fractionalised before this height have no seeded positions and income "+
					"already in their vaults remains owed to nobody",
			)
			return vm, nil
		},
	},
	{
		// Two findings from an independent review on 2026-08-31, both in
		// x/netting and both cases where a control's intent was weaker than its
		// implementation suggested.
		//
		// The gross-settlement threshold looked at one obligation at a time, so
		// splitting a payment put the whole of it inside the deferred window —
		// transaction structuring, and the first thing a supervisor tests for.
		// It was never a solvency hole, since the net debit cap still bound;
		// what it defeated was the reason high-value flows are kept out of that
		// window at all. Denom policies gain an aggregate ceiling per
		// participant per cycle, and an obligation crossing it settles gross
		// rather than being refused: the payer is entitled to pay, just not to
		// defer.
		//
		// And a slice that would not settle was retried forever with its
		// participants' collateral locked, with no timeout, no escalation and
		// no message able to release it. Holds now carry the cycle they began
		// at, an overdue one raises an event every boundary, and governance can
		// abandon one — releasing collateral WITHOUT touching a single
		// obligation, because the record of who owed what is the thing that
		// must survive.
		//
		// No migration. Both new params default to zero, which disables both
		// behaviours and leaves this chain exactly as it was until governance
		// sets them; and there are no held slices to stamp, on this chain or
		// any other, because none has ever failed to settle.
		Name: "structuring-and-stuck-slices",
		Handler: func(ctx sdk.Context, app *App, fromVM module.VersionMap) (module.VersionMap, error) {
			vm, err := app.ModuleManager.RunMigrations(ctx, app.Configurator(), fromVM)
			if err != nil {
				return nil, err
			}
			ctx.Logger().Info(
				"x/netting gained an aggregate ceiling and a clock on held slices",
				"structuring", "a participant's total netted value per cycle is now capped per currency; "+
					"crossing it settles gross rather than refusing, and the cap is OFF until governance sets it",
				"holds", "a held slice records when it was first held and raises an event every cycle once "+
					"past max_hold_cycles; governance may abandon one, which releases collateral and "+
					"edits no obligation",
				"defaults", "both are zero, so nothing changes on this chain until a proposal sets them",
			)
			return vm, nil
		},
	},
	{
		// Post-quantum step 2: a viewing key may carry its X-Wing hybrid form.
		//
		// MsgRegisterViewingKey gains field 7, xwing_public_key, whose X25519
		// half must be the classical key it is registered with. An old binary
		// does not know the field and rejects a transaction carrying it, while
		// this one accepts it, so the change takes a halt even though nothing
		// is migrated. Envelope version 2 (x/paymsg) is checked only off chain,
		// where payloads are stored; the chain records their hashes and nothing
		// else, so it needs nothing here.
		//
		// NO STORE UPGRADE and NO CONSENSUS VERSION BUMP. The field lives in the
		// existing ViewingKey record under x/alias's existing store, every key
		// already registered decodes with it empty, and an empty one is a
		// classical key exactly as before.
		//
		// The handler still reads every stored key through the new rule. Genesis
		// validation now runs ValidateHybridViewingKey on each one, so a key the
		// rule refused would surface only at the next state export, as a genesis
		// that will not validate. Refusing the upgrade here is the cheaper place
		// to learn that.
		//
		// Shipped on its own on 2026-12-13 by the owner's decision, rather than
		// with x/emailpay as planned on 2026-12-04.
		Name: "hybrid-viewing-keys",
		Handler: func(ctx sdk.Context, app *App, fromVM module.VersionMap) (module.VersionMap, error) {
			vm, err := app.ModuleManager.RunMigrations(ctx, app.Configurator(), fromVM)
			if err != nil {
				return nil, err
			}
			keys := 0
			if err := app.AliasKeeper.ViewingKeys.Walk(ctx, nil,
				func(_ collections.Pair[string, uint64], k aliastypes.ViewingKey) (bool, error) {
					keys++
					if err := aliastypes.ValidateHybridViewingKey(k.PublicKey, k.XwingPublicKey); err != nil {
						return true, fmt.Errorf("viewing key %s/%d: %w", k.Address, k.Version, err)
					}
					return false, nil
				},
			); err != nil {
				return nil, fmt.Errorf("reading the viewing keys before hybrid keys arrive: %w", err)
			}
			ctx.Logger().Info(
				"viewing keys may now carry their post-quantum hybrid form",
				"field", "MsgRegisterViewingKey.xwing_public_key, 1,216 bytes of X-Wing whose X25519 half "+
					"must be the classical key; optional, and a key without it is classical as before",
				"existing", fmt.Sprintf("%d stored viewing key(s) checked against the new rule", keys),
			)
			return vm, nil
		},
	},
	{
		// Post-quantum step 4, part four: an account's post-quantum keys are
		// bound on chain.
		//
		// x/alias gains MsgBindPQKeys, signed by the account itself and carrying
		// both signatures of the binding (secp256k1 and ML-DSA-65); a second
		// message, MsgClearPQBinding, lets governance alone remove one. Two
		// queries read them back, and genesis carries them. An old binary does
		// not know the messages, so the change takes a halt even though nothing
		// is migrated.
		//
		// NO STORE UPGRADE and NO CONSENSUS VERSION BUMP. The bindings are a new
		// keeper map under a prefix of x/alias's existing store, empty on every
		// chain that exists, so there is nothing to move.
		//
		// The handler still reads every stored binding through pqsig.VerifyBinding,
		// the check genesis validation applies. A binding that fails would
		// surface only at the next state export, as a genesis that will not
		// validate, so refusing the upgrade here is the cheaper place to learn it.
		//
		// Shipped on its own on 2026-12-14 by the owner's decision.
		Name: "pq-bindings",
		Handler: func(ctx sdk.Context, app *App, fromVM module.VersionMap) (module.VersionMap, error) {
			vm, err := app.ModuleManager.RunMigrations(ctx, app.Configurator(), fromVM)
			if err != nil {
				return nil, err
			}
			bindings := 0
			if err := app.AliasKeeper.PQBindings.Walk(ctx, nil,
				func(address string, b aliastypes.PQBinding) (bool, error) {
					bindings++
					if err := pqsig.VerifyBinding(b.Binding(), address); err != nil {
						return true, fmt.Errorf("the stored post-quantum binding of %s failed verification: %w", address, err)
					}
					return false, nil
				},
			); err != nil {
				// Either a binding failed verification (named above) or the
				// store could not be read: both refuse the upgrade.
				return nil, fmt.Errorf("pq-bindings upgrade refused while checking the stored post-quantum bindings: %w", err)
			}
			ctx.Logger().Info(
				"an account's post-quantum keys can now be bound on chain",
				"messages", "MsgBindPQKeys (the account binds once; the same keys again succeed) and "+
					"MsgClearPQBinding (governance only)",
				"existing", fmt.Sprintf("%d stored binding(s) verified", bindings),
			)
			return vm, nil
		},
	},
	{
		// Post-quantum step 4, part five: a transaction may carry a second,
		// post-quantum signature, and governance may require it.
		//
		// The ante chain accepts one transaction extension, PQTxSignatures, and
		// verifies each signature in it against the key its signer bound on
		// chain (pq-bindings). x/alias gains the parameter
		// pq_signatures_required, off, which governance turns on once the apps
		// sign twice. An old binary refuses the extension, so a transaction
		// carrying one would split the two, which is what the halt is for.
		//
		// NO STORE UPGRADE and NO CONSENSUS VERSION BUMP. The parameter is a new
		// field of a record that exists, and a record written without it reads
		// as off.
		//
		// The handler makes sure of that rather than assuming it. A chain that
		// came out of this upgrade with the rule on would refuse every bound
		// account at once, before any app knew how to sign for it.
		//
		// Shipped on its own by the owner's decision of 2026-12-22.
		Name: "pq-tx-signatures",
		Handler: func(ctx sdk.Context, app *App, fromVM module.VersionMap) (module.VersionMap, error) {
			vm, err := app.ModuleManager.RunMigrations(ctx, app.Configurator(), fromVM)
			if err != nil {
				return nil, err
			}
			required, err := app.AliasKeeper.PQSignaturesRequired(ctx)
			if err != nil {
				return nil, fmt.Errorf("pq-tx-signatures upgrade refused while reading x/alias's parameters: %w", err)
			}
			if required {
				return nil, errors.New("pq-tx-signatures upgrade refused: pq_signatures_required is already on, and no app can sign for it yet")
			}
			ctx.Logger().Info(
				"a transaction can now carry a post-quantum signature beside each secp256k1 one",
				"extension", aliastypes.PQTxSignaturesTypeURL,
				"required", "no: governance turns it on with x/alias's pq_signatures_required",
			)
			return vm, nil
		},
	},
}, profileUpgrades)

// setupUpgradeHandlers registers every upgrade with the upgrade keeper and
// configures the store loader for whichever one is due.
//
// Called from New before the app loads its stores, because the store loader has
// to be set before that happens — doing it afterwards silently has no effect,
// and the added store is then missing at the height the upgrade takes effect.
func (app *App) setupUpgradeHandlers() {
	for _, u := range upgrades {
		upgrade := u // captured per iteration

		app.UpgradeKeeper.SetUpgradeHandler(
			upgrade.Name,
			func(ctx context.Context, plan upgradetypes.Plan, fromVM module.VersionMap) (module.VersionMap, error) {
				sdkCtx := sdk.UnwrapSDKContext(ctx)
				sdkCtx.Logger().Info("running upgrade", "name", upgrade.Name, "height", plan.Height)

				if upgrade.Handler != nil {
					return upgrade.Handler(sdkCtx, app, fromVM)
				}
				return app.ModuleManager.RunMigrations(ctx, app.Configurator(), fromVM)
			},
		)
	}

	upgradeInfo, err := app.UpgradeKeeper.ReadUpgradeInfoFromDisk()
	if err != nil {
		panic(fmt.Errorf("reading upgrade info: %w", err))
	}

	// Skipped heights are an operator escape hatch, not something to override.
	if app.UpgradeKeeper.IsSkipHeight(upgradeInfo.Height) {
		return
	}

	for _, upgrade := range upgrades {
		if upgrade.Name != upgradeInfo.Name {
			continue
		}
		if len(upgrade.StoreUpgrades.Added) == 0 &&
			len(upgrade.StoreUpgrades.Renamed) == 0 &&
			len(upgrade.StoreUpgrades.Deleted) == 0 {
			continue
		}

		storeUpgrades := upgrade.StoreUpgrades
		app.SetStoreLoader(upgradetypes.UpgradeStoreLoader(upgradeInfo.Height, &storeUpgrades))
		return
	}
}
