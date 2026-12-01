// Mirrors the response shapes in ../src/contracts.ts (field names must match exactly).
export interface Account {
  id: number;
  name: string | null;
  /** Present only for accounts whose token this browser holds. */
  balance?: number;
  created_at?: string;
}

export interface CreatedAccount {
  account: Account;
  token: string;
}

export interface Audit {
  ok: boolean;
}

export interface DepositResponse {
  id: number;
  balance: number;
  transaction_id: string;
}

export interface TransferResponse {
  from_balance: number;
  to_balance: number;
  transaction_id: string;
}

export interface Transaction {
  transaction_id: string;
  type: 'DEPOSIT' | 'TRANSFER';
  from_id: number | null;
  to_id: number;
  amount_paise: number;
  created_at: string;
}

export interface AccountTransfer {
  transaction_id: string;
  type: 'DEPOSIT' | 'TRANSFER';
  from: number | null;
  to: number;
  amount: number;
  direction: 'deposit' | 'sent' | 'received';
  created_at: string;
}
