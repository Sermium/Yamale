/**
 * This chain's own messages, registered so they can be signed.
 *
 * CosmJS can only encode message types it has been given an encoder for. Its
 * default registry covers the standard Cosmos modules, which is why transfers,
 * staking and votes worked from the start and payments, treasury spends and
 * swaps did not — signing one is not a matter of knowing its type URL, it is a
 * matter of turning it into protobuf bytes.
 *
 * The encoders come from `./generated`, which is produced by `make proto-ts`
 * from the same .proto files the chain is built from. That is the whole point:
 * a client that hand-wrote its encoders would drift from the chain the first
 * time a field was added, and drift silently.
 */

import { defaultRegistryTypes } from '@cosmjs/stargate';
import { Registry, type GeneratedType } from '@cosmjs/proto-signing';

import * as amm from './generated/blockchain/amm/v1/tx.ts';
import * as builderfee from './generated/blockchain/builderfee/v1/tx.ts';
import * as constitution from './generated/blockchain/constitution/v1/tx.ts';
import * as enforcement from './generated/blockchain/enforcement/v1/tx.ts';
import * as alias from './generated/blockchain/alias/v1/tx.ts';
import * as feegrant from './generated/cosmos/feegrant/v1beta1/tx.ts';
import * as jewel from './generated/blockchain/jewel/v1/tx.ts';
import * as market from './generated/blockchain/market/v1/tx.ts';
import * as netting from './generated/blockchain/netting/v1/tx.ts';
import * as oracle from './generated/blockchain/oracle/v1/tx.ts';
import * as paymsg from './generated/blockchain/paymsg/v1/tx.ts';
import * as selfcustody from './generated/blockchain/selfcustody/v1/tx.ts';
import * as stablecoin from './generated/blockchain/stablecoin/v1/tx.ts';
import * as tokenisation from './generated/blockchain/tokenisation/v1/tx.ts';
import * as treasury from './generated/blockchain/treasury/v1/tx.ts';
import * as validatorgov from './generated/blockchain/validatorgov/v1/tx.ts';

/**
 * Every message this chain adds, paired with its type URL.
 *
 * Authority-gated messages — the `Approve*` family, `UpdateParams` — are
 * included deliberately. They can only be executed by the governance module
 * account, so registering them does not grant anyone anything; what it does is
 * let an interface *build* one to put inside a proposal, which is otherwise a
 * CLI-only step in every one of the approval flows.
 */
export const CHAIN_MESSAGE_TYPES: ReadonlyArray<[string, GeneratedType]> = [
  // Fee grants. Not this chain's own messages, but not in CosmJS's default
  // registry either — and they are how an institution pays the network fee for
  // a customer who holds only their own currency. Without them the answer to
  // "must my customers hold YML?" is yes, from a browser at least.
  ['/cosmos.feegrant.v1beta1.MsgGrantAllowance', feegrant.MsgGrantAllowance],
  ['/cosmos.feegrant.v1beta1.MsgRevokeAllowance', feegrant.MsgRevokeAllowance],

  // Payments
  ['/blockchain.paymsg.v1.MsgSendPayment', paymsg.MsgSendPayment],
  ['/blockchain.paymsg.v1.MsgApplyParticipant', paymsg.MsgApplyParticipant],
  ['/blockchain.paymsg.v1.MsgApproveParticipant', paymsg.MsgApproveParticipant],
  ['/blockchain.paymsg.v1.MsgRegisterCustomer', paymsg.MsgRegisterCustomer],
  ['/blockchain.paymsg.v1.MsgConfirmParticipant', paymsg.MsgConfirmParticipant],

  // Treasuries
  ['/blockchain.treasury.v1.MsgCreateTreasury', treasury.MsgCreateTreasury],
  ['/blockchain.treasury.v1.MsgDeposit', treasury.MsgDeposit],
  ['/blockchain.treasury.v1.MsgSpend', treasury.MsgSpend],
  ['/blockchain.treasury.v1.MsgCreateLock', treasury.MsgCreateLock],
  // Conditional locks — escrow. The chain holds the money between the deal and
  // its end, which is the one guarantee an application cannot give itself.
  ['/blockchain.treasury.v1.MsgOpenEscrow', treasury.MsgOpenEscrow],
  ['/blockchain.treasury.v1.MsgReleaseEscrow', treasury.MsgReleaseEscrow],
  ['/blockchain.treasury.v1.MsgDisputeEscrow', treasury.MsgDisputeEscrow],
  ['/blockchain.treasury.v1.MsgResolveEscrow', treasury.MsgResolveEscrow],
  ['/blockchain.treasury.v1.MsgClaimLock', treasury.MsgClaimLock],
  ['/blockchain.treasury.v1.MsgRevokeLock', treasury.MsgRevokeLock],
  ['/blockchain.treasury.v1.MsgAssignRole', treasury.MsgAssignRole],
  ['/blockchain.treasury.v1.MsgRevokeRole', treasury.MsgRevokeRole],
  ['/blockchain.treasury.v1.MsgSetSpendPolicy', treasury.MsgSetSpendPolicy],
  ['/blockchain.treasury.v1.MsgSetPaused', treasury.MsgSetPaused],
  ['/blockchain.treasury.v1.MsgSetAdmin', treasury.MsgSetAdmin],

  // Trading
  ['/blockchain.amm.v1.MsgCreatePool', amm.MsgCreatePool],
  ['/blockchain.amm.v1.MsgJoinPool', amm.MsgJoinPool],
  ['/blockchain.amm.v1.MsgExitPool', amm.MsgExitPool],
  ['/blockchain.amm.v1.MsgSwap', amm.MsgSwap],

  // Currencies
  ['/blockchain.stablecoin.v1.MsgRegisterCurrency', stablecoin.MsgRegisterCurrency],
  ['/blockchain.stablecoin.v1.MsgMintCoin', stablecoin.MsgMintCoin],
  ['/blockchain.stablecoin.v1.MsgBurnCoin', stablecoin.MsgBurnCoin],
  ['/blockchain.stablecoin.v1.MsgApproveIssuer', stablecoin.MsgApproveIssuer],

  // Prices and valuations
  ['/blockchain.oracle.v1.MsgSubmitExchangeRates', oracle.MsgSubmitExchangeRates],
  ['/blockchain.oracle.v1.MsgDelegateFeeder', oracle.MsgDelegateFeeder],
  ['/blockchain.oracle.v1.MsgApplyAppraiser', oracle.MsgApplyAppraiser],
  ['/blockchain.oracle.v1.MsgApproveAppraiser', oracle.MsgApproveAppraiser],
  ['/blockchain.oracle.v1.MsgRevokeAppraiser', oracle.MsgRevokeAppraiser],
  ['/blockchain.oracle.v1.MsgSubmitAppraisal', oracle.MsgSubmitAppraisal],

  // Freezing and recovering stolen assets
  ['/blockchain.alias.v1.MsgRegisterAlias', alias.MsgRegisterAlias],
  ['/blockchain.alias.v1.MsgRotateAlias', alias.MsgRotateAlias],
  ['/blockchain.alias.v1.MsgBindPQKeys', alias.MsgBindPQKeys],
  ['/blockchain.alias.v1.MsgClearPQBinding', alias.MsgClearPQBinding],
  ['/blockchain.alias.v1.MsgSetJurisdiction', alias.MsgSetJurisdiction],
  ['/blockchain.alias.v1.MsgRegisterViewingKey', alias.MsgRegisterViewingKey],
  ['/blockchain.alias.v1.MsgRevokeViewingKey', alias.MsgRevokeViewingKey],
  ['/blockchain.alias.v1.MsgAppointRegulator', alias.MsgAppointRegulator],
  ['/blockchain.alias.v1.MsgGrantAuditor', alias.MsgGrantAuditor],
  ['/blockchain.paymsg.v1.MsgSetPayloadStore', paymsg.MsgSetPayloadStore],
  ['/blockchain.enforcement.v1.MsgOpenCase', enforcement.MsgOpenCase],
  ['/blockchain.enforcement.v1.MsgVoteCase', enforcement.MsgVoteCase],
  ['/blockchain.enforcement.v1.MsgWithdrawCase', enforcement.MsgWithdrawCase],
  ['/blockchain.enforcement.v1.MsgSweep', enforcement.MsgSweep],
  ['/blockchain.enforcement.v1.MsgReverseCase', enforcement.MsgReverseCase],
  ['/blockchain.enforcement.v1.MsgEmergencyFreeze', enforcement.MsgEmergencyFreeze],
  ['/blockchain.enforcement.v1.MsgEmergencyRelease', enforcement.MsgEmergencyRelease],

  // Taking one's own key: ask, wait, confirm. The Wallet refuses to add a second
  // signature to the first and last for another application (pqtx.ts).
  ['/blockchain.selfcustody.v1.MsgRequestDisclosure', selfcustody.MsgRequestDisclosure],
  ['/blockchain.selfcustody.v1.MsgCancelDisclosure', selfcustody.MsgCancelDisclosure],
  ['/blockchain.selfcustody.v1.MsgConfirmDisclosure', selfcustody.MsgConfirmDisclosure],

  // Validator onboarding
  ['/blockchain.validatorgov.v1.MsgApplyValidator', validatorgov.MsgApplyValidator],
  ['/blockchain.validatorgov.v1.MsgApproveValidator', validatorgov.MsgApproveValidator],
  // Operator key rotation. The recovery path is the one that most needs to be
  // buildable from an interface: whoever notices a lost key is rarely the
  // person who lost it, and telling them to install the CLI first is how a
  // validator stays unrecoverable.
  ['/blockchain.validatorgov.v1.MsgRotateOperator', validatorgov.MsgRotateOperator],
  ['/blockchain.validatorgov.v1.MsgProposeOperatorRecovery', validatorgov.MsgProposeOperatorRecovery],
  ['/blockchain.validatorgov.v1.MsgApproveOperatorRecovery', validatorgov.MsgApproveOperatorRecovery],
  ['/blockchain.validatorgov.v1.MsgCancelOperatorRotation', validatorgov.MsgCancelOperatorRotation],
  // The beneficial-ownership register. Re-attestation is signed by the operator
  // itself and has to be routine, so it has to be doable from an interface: an
  // annual declaration that requires a terminal is an annual declaration that
  // goes stale.
  ['/blockchain.validatorgov.v1.MsgAttestOwnership', validatorgov.MsgAttestOwnership],
  ['/blockchain.validatorgov.v1.MsgSetValidatorPower', validatorgov.MsgSetValidatorPower],

  // The constitution. Ratifying an amendment is the one action here a validator
  // takes with its own key, and it is the action with the longest consequences
  // on this chain — so it must not be the one that needs a CLI. The proposal
  // and withdrawal messages are authority-gated and registered for the same
  // reason the other Approve* messages are: an interface has to be able to
  // build one to put inside a proposal.
  ['/blockchain.constitution.v1.MsgProposeAmendment', constitution.MsgProposeAmendment],
  ['/blockchain.constitution.v1.MsgRatifyAmendment', constitution.MsgRatifyAmendment],
  ['/blockchain.constitution.v1.MsgWithdrawAmendment', constitution.MsgWithdrawAmendment],

  // Builder fee share
  ['/blockchain.builderfee.v1.MsgRegisterBuilder', builderfee.MsgRegisterBuilder],
  ['/blockchain.builderfee.v1.MsgApproveBuilder', builderfee.MsgApproveBuilder],

  // Netting and settlement. A participant's back office builds these, not a
  // person at a terminal — an obligation is the output of a day's matching on
  // an institution's own ledger, so the path that has to work is a service
  // signing on a schedule rather than a CLI invocation.
  ['/blockchain.netting.v1.MsgPostReserve', netting.MsgPostReserve],
  ['/blockchain.netting.v1.MsgWithdrawReserve', netting.MsgWithdrawReserve],
  ['/blockchain.netting.v1.MsgSubmitObligation', netting.MsgSubmitObligation],

  // Real-world-asset vehicles. Three of these are signed by an ordinary holder
  // rather than by an institution — Claim, Redeem and DisputeSale — and until
  // they were registered here no browser could build one, which meant the only
  // people who could take their income out of a vault, exit a realised vehicle
  // or challenge a reported sale price were people with the CLI installed.
  //
  // That is a worse gap than it looks. The challenge window is the single
  // protection a shareholder has against a sponsor under-reporting what the
  // asset sold for, and a window only a node operator can act inside is a
  // window most holders do not have.
  ['/blockchain.tokenisation.v1.MsgCreateCollection', tokenisation.MsgCreateCollection],
  ['/blockchain.tokenisation.v1.MsgSetCollectionAuthority', tokenisation.MsgSetCollectionAuthority],
  ['/blockchain.tokenisation.v1.MsgMintAsset', tokenisation.MsgMintAsset],
  ['/blockchain.tokenisation.v1.MsgFractionalise', tokenisation.MsgFractionalise],
  ['/blockchain.tokenisation.v1.MsgTransferAsset', tokenisation.MsgTransferAsset],
  ['/blockchain.tokenisation.v1.MsgFundVault', tokenisation.MsgFundVault],
  ['/blockchain.tokenisation.v1.MsgReportSale', tokenisation.MsgReportSale],
  ['/blockchain.tokenisation.v1.MsgAttestSale', tokenisation.MsgAttestSale],
  ['/blockchain.tokenisation.v1.MsgDisputeSale', tokenisation.MsgDisputeSale],
  ['/blockchain.tokenisation.v1.MsgResolveDispute', tokenisation.MsgResolveDispute],
  ['/blockchain.tokenisation.v1.MsgClaim', tokenisation.MsgClaim],
  ['/blockchain.tokenisation.v1.MsgRedeem', tokenisation.MsgRedeem],

  // The secondary market. Registered for the same reason the tokenisation
  // messages above were: without it, the only people who could sell a
  // shareholding are people with the CLI installed.
  //
  // That gap matters more here than almost anywhere else on this chain. The
  // whole complaint about owning a share of a private vehicle is that there is
  // no way out of it, and a market reachable only from a terminal is not a way
  // out for the holders who have that complaint.
  ['/blockchain.market.v1.MsgList', market.MsgList],
  ['/blockchain.market.v1.MsgBuy', market.MsgBuy],
  ['/blockchain.market.v1.MsgCancelListing', market.MsgCancelListing],
  ['/blockchain.market.v1.MsgOpenAuction', market.MsgOpenAuction],
  ['/blockchain.market.v1.MsgBid', market.MsgBid],
  ['/blockchain.market.v1.MsgSettleAuction', market.MsgSettleAuction],
  ['/blockchain.market.v1.MsgCancelAuction', market.MsgCancelAuction],
  ['/blockchain.market.v1.MsgPlaceOrder', market.MsgPlaceOrder],
  ['/blockchain.market.v1.MsgCancelOrder', market.MsgCancelOrder],

  // Jewels. The office's messages and UpdateParams are registered so an
  // office proposal can be built from a browser; registering grants nobody
  // anything, the module checks who signed.
  ['/blockchain.jewel.v1.MsgUpdateParams', jewel.MsgUpdateParams],
  ['/blockchain.jewel.v1.MsgAdmitJeweler', jewel.MsgAdmitJeweler],
  ['/blockchain.jewel.v1.MsgSuspendJeweler', jewel.MsgSuspendJeweler],
  ['/blockchain.jewel.v1.MsgReinstateJeweler', jewel.MsgReinstateJeweler],
  ['/blockchain.jewel.v1.MsgSetStaff', jewel.MsgSetStaff],
  ['/blockchain.jewel.v1.MsgRegisterJewel', jewel.MsgRegisterJewel],
  ['/blockchain.jewel.v1.MsgAmendJewel', jewel.MsgAmendJewel],
  ['/blockchain.jewel.v1.MsgOfferJewel', jewel.MsgOfferJewel],
  ['/blockchain.jewel.v1.MsgCancelOffer', jewel.MsgCancelOffer],
  ['/blockchain.jewel.v1.MsgAcceptOffer', jewel.MsgAcceptOffer],
  ['/blockchain.jewel.v1.MsgClaimOffer', jewel.MsgClaimOffer],
  ['/blockchain.jewel.v1.MsgReportStolen', jewel.MsgReportStolen],
  ['/blockchain.jewel.v1.MsgClearStolen', jewel.MsgClearStolen],
  ['/blockchain.jewel.v1.MsgAttachBenefit', jewel.MsgAttachBenefit],
  ['/blockchain.jewel.v1.MsgRedeemBenefit', jewel.MsgRedeemBenefit],
  ['/blockchain.jewel.v1.MsgProposeReassignment', jewel.MsgProposeReassignment],
  ['/blockchain.jewel.v1.MsgVetoReassignment', jewel.MsgVetoReassignment],
  ['/blockchain.jewel.v1.MsgCompleteReassignment', jewel.MsgCompleteReassignment],
  ['/blockchain.jewel.v1.MsgIssueCard', jewel.MsgIssueCard],
  ['/blockchain.jewel.v1.MsgFileClaim', jewel.MsgFileClaim],
  ['/blockchain.jewel.v1.MsgApproveClaim', jewel.MsgApproveClaim],
  ['/blockchain.jewel.v1.MsgRejectClaim', jewel.MsgRejectClaim],
  ['/blockchain.jewel.v1.MsgWithdrawClaim', jewel.MsgWithdrawClaim],
  ['/blockchain.jewel.v1.MsgProposeBusinessMove', jewel.MsgProposeBusinessMove],
  ['/blockchain.jewel.v1.MsgAcceptBusinessMove', jewel.MsgAcceptBusinessMove],
  ['/blockchain.jewel.v1.MsgListJewel', jewel.MsgListJewel],
  ['/blockchain.jewel.v1.MsgUnlistJewel', jewel.MsgUnlistJewel],
  ['/blockchain.jewel.v1.MsgBuyJewel', jewel.MsgBuyJewel],
  ['/blockchain.jewel.v1.MsgWithdrawSaleFees', jewel.MsgWithdrawSaleFees],
];

/**
 * A registry covering the standard Cosmos messages and this chain's own.
 *
 * Built once and shared: constructing one per signer would re-register every
 * type on each connection for no benefit.
 */
export function chainRegistry(): Registry {
  return new Registry([...defaultRegistryTypes, ...CHAIN_MESSAGE_TYPES]);
}
