import test from 'node:test';
import assert from 'node:assert/strict';
import {MONEY_GONE,isMoneyGone} from '../src/wallet/gone.ts';

test('money that was already taken is told apart from a mint that is away',()=>{
  for(const cause of [Error(MONEY_GONE),Error('Token Already Spent'),Error('Token already spent.'),Error('Proofs are spent'),Error('This token has already been received or has a pending recovery.'),Object.assign(Error('Bad request'),{code:11001}),'token already used'])assert(isMoneyGone(cause),String(cause));
  for(const cause of [Error('Failed to fetch'),Error('Unlock your wallet first.'),Object.assign(Error('Keyset unknown'),{code:12001}),undefined])assert(!isMoneyGone(cause),String(cause));
});
