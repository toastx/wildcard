use anchor_lang::prelude::*;

#[error_code]
pub enum DealError {
    #[msg("Box index out of range")]
    InvalidBox,
    #[msg("Box already opened")]
    BoxAlreadyOpen,
    #[msg("The player's box opens only after six other boxes")]
    PlayerBoxLocked,
    #[msg("After six opens only the player's box may be opened")]
    MustOpenPlayerBox,
    #[msg("Instruction not allowed in the current phase")]
    WrongPhase,
    #[msg("Callback does not match the pending open")]
    StaleCallback,
    #[msg("Round is not settled")]
    NotSettled,
    #[msg("Mint does not match the payout")]
    WrongMint,
    #[msg("The last round bought is not finished and paid")]
    RoundInProgress,
    #[msg("Buy a round first")]
    RoundNotBought,
    #[msg("Round already paid")]
    AlreadyPaid,
    #[msg("Not a seat account")]
    InvalidSeat,
    #[msg("Only the Delegation Program may run this action")]
    Unauthorized,
}
