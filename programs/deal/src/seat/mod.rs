//! A player's seat: its state, opening it, and delegating it to the rollup.

mod delegate_seat;
mod open_seat;
mod state;

pub use delegate_seat::*;
pub use open_seat::*;
pub use state::*;
