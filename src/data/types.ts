export type MarketingStatus =
  | 'never_marketed'
  | 'contacted_1'
  | 'contacted_2'
  | 'contacted_3'
  | 'followup_due'
  | 'rehit_due'
  | 'wrong_number'
  | 'opted_out';

export type OwnerType = 'Individual' | 'LLC' | 'Trust' | 'Corporation';

/** One phone of a property: the number and its line type ('mobile', 'landline', 'voip', ...) when the source gave it. */
export interface PhoneOption {
  number: string;
  lineType: string | null;
}

export interface LandRecord {
  id: string;
  apn: string;
  state: string;
  county: string;
  zip: string;
  acres: number;
  ownerName: string;
  ownerType: OwnerType;
  phone: string;
  /** Every phone of the property in its saved order, with its line type when known (for picking the number to text). */
  phoneList?: PhoneOption[];
  status: MarketingStatus;
  timesContacted: number;
  responded: boolean;
  lastContactedAt: string | null;
  acquiredAt: string;
  assignedTo: string | null;
  /** Owner verification from SmarterContact labels (see ownerVerification.ts). Unset until the owner has been classified. */
  ownerVerification?: 'verified' | 'likely' | 'unverified' | 'wrong_number';
}

export interface Market {
  id: string;
  name: string;
  state: string;
  county: string;
  acreRange: string;
  ownership: string;
  purchasedAt: string;
  recordCount: number;
  avgContacts: number;
  responseRate: number;
  contactedShare: number;
  nextRehitAt: string;
}

export interface Campaign {
  id: string;
  name: string;
  state: string;
  county: string;
  contacted: number;
  sent: number;
  responses: number;
  wrongNumbers: number;
  optOuts: number;
  responseRate: number;
  lastActivityAt: string | null;
}

export interface ActivityEvent {
  id: string;
  user: string;
  action: string;
  at: string;
}

export interface DataResult<T> {
  data: T;
  source: 'supabase' | 'none';
  fetchedAt: string;
}
