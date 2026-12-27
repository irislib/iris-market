//! How much money a payment is missing, so people can add the right amount at once.
use super::Wallet;
use anyhow::{Result, anyhow};
use cashu::CurrencyUnit;

/// What has to be handed over so that `amount` is left once the recipient has paid the fee for spending it.
/// `fee` is what the coins of a given total cost.
pub(super) fn gross(amount: u64, fee: impl Fn(u64) -> u64) -> u64 {
    let mut total = amount;
    for _ in 0..64 {
        let next = amount.saturating_add(fee(total));
        if next <= total {
            break;
        }
        total = next;
    }
    total
}

/// The balance that surely pays `amount` from `coins` saved coins plus newly added money.
fn missing_sats(amount: u64, balance: u64, coins: u64, fee_ppk: u64) -> u64 {
    let fee = |count: u64| count.saturating_mul(fee_ppk).div_ceil(1000);
    // The coins the recipient gets carry the fee for spending them.
    let send = gross(amount, |total| fee(u64::from(total.count_ones())));
    // Added money arrives as a few coins of each size, and any of them may be needed.
    let mut missing = send.saturating_sub(balance).max(1);
    for _ in 0..64 {
        let added = 4 * u64::from(u64::BITS - missing.leading_zeros());
        let next = send
            .saturating_add(fee(coins.saturating_add(added)))
            .saturating_sub(balance);
        if next <= missing {
            break;
        }
        missing = next;
    }
    missing
}

impl Wallet {
    /// Replaces a bare "insufficient funds" with the amount to add. Other errors stay as they are.
    pub(super) async fn explain_shortfall(
        &self,
        mint: &str,
        amount: u64,
        error: anyhow::Error,
    ) -> anyhow::Error {
        let text = format!("{error:#}").to_lowercase();
        if !text.contains("insufficient") && !text.contains("not enough") {
            return error;
        }
        match self.missing_for(mint, amount).await {
            Ok(sats) => {
                let used = if self.used_lately(mint).await {
                    ". Some of its money was used on another device."
                } else {
                    ""
                };
                anyhow!("Not enough money in this wallet. Add {sats} sats{used}")
            }
            Err(_) => error,
        }
    }
    async fn missing_for(&self, mint: &str, amount: u64) -> Result<u64> {
        let (balance, coins, fee) = self.coins_at(mint).await?;
        Ok(missing_sats(amount, balance, coins, fee))
    }
    /// The balance at a mint after the fee for spending every saved coin.
    pub(super) async fn spendable(&self, mint: &str) -> Result<u64> {
        let (balance, coins, fee) = self.coins_at(mint).await?;
        Ok(balance.saturating_sub(coins.saturating_mul(fee).div_ceil(1000)))
    }
    /// The whole balance at a mint, in how many coins, and its fee.
    pub(super) async fn coins_at(&self, mint: &str) -> Result<(u64, u64, u64)> {
        let wallet = cdk::Wallet::new(
            mint,
            CurrencyUnit::Sat,
            self.escrow_db().await?.clone(),
            *self.seed,
            None,
        )?;
        let coins = wallet.get_unspent_proofs().await?;
        let balance = wallet.total_balance().await?.to_u64();
        let fee = wallet
            .active_keyset_with_policy(Default::default())
            .await?
            .input_fee_ppk;
        Ok((balance, coins.len() as u64, fee))
    }
}

#[cfg(test)]
mod tests {
    use super::{gross, missing_sats};

    #[test]
    fn what_arrives_is_never_less_than_agreed() {
        for ppk in [0, 100, 150, 400, 1000] {
            let fee = |total: u64| (u64::from(total.count_ones()) * ppk).div_ceil(1000);
            for amount in 1..5000 {
                let total = gross(amount, fee);
                assert!(total - fee(total) >= amount, "{amount} at {ppk}");
            }
            assert!(ppk > 0 || gross(70, fee) == 70);
        }
        assert_eq!(
            gross(70, |total| (u64::from(total.count_ones()) * 400)
                .div_ceil(1000)),
            72
        );
    }

    #[test]
    fn the_missing_amount_covers_the_fees_of_many_small_coins() {
        assert_eq!(missing_sats(24, 0, 0, 0), 24);
        assert_eq!(missing_sats(24, 20, 3, 0), 4);
        // 0.4 sats for each coin: more money means more coins, and those cost too.
        assert_eq!(missing_sats(24, 0, 0, 400), 36);
        assert_eq!(missing_sats(24, 28, 12, 400), 10);
        // An ordinary fee stays small next to an ordinary price.
        assert!(missing_sats(20_000, 0, 0, 100) <= 20_010);
        // A hostile fee must not hang or overflow.
        assert!(missing_sats(u64::MAX / 2, 0, 0, u64::MAX) > 0);
    }
}
