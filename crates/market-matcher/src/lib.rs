//! An optional matchmaker for Iris Market.
//!
//! It connects people who need a delivery or a ride with couriers and drivers. It only suggests:
//! both sides answer for themselves, and they order and pay each other as usual.
//!
//! - [`engine`] decides who suits whom. It is pure and does no input or output.
//! - [`text`] reads the one line people share.
//! - [`desk`] remembers who was asked and what they answered.
//! - [`runner`] connects the desk to a market profile.
mod area;
pub mod desk;
pub mod engine;
pub mod runner;
pub mod text;
