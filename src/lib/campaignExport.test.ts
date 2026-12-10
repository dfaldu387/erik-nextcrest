import { describe, expect, it } from 'vitest';
import type { LandRecord } from '@/data/types';
import { planCampaignExport } from './campaignExport';

const PHONE_REASON = 'Phone opted out (SmarterContact or suppression list)';

function record(id: string, phone: string, overrides: Partial<LandRecord> = {}): LandRecord {
  return { id, phone, status: 'contacted_1', responded: false, ...overrides } as unknown as LandRecord;
}

describe('planCampaignExport with suppressed phones', () => {
  it('leaves out a record whose phone is on the opt-out list', () => {
    const plan = planCampaignExport([record('a', '3373050777'), record('b', '9413500116')], new Set(['3373050777']));
    expect(plan.included.map((r) => r.id)).toEqual(['b']);
    expect(plan.excluded[PHONE_REASON]).toBe(1);
  });

  it('matches numbers written in different formats', () => {
    const plan = planCampaignExport([record('a', '+1 (337) 305-0777')], new Set(['3373050777']));
    expect(plan.included).toHaveLength(0);
    expect(plan.excluded[PHONE_REASON]).toBe(1);
  });

  it('keeps every record when no suppressed numbers are given', () => {
    const plan = planCampaignExport([record('a', '3373050777')]);
    expect(plan.included).toHaveLength(1);
    expect(plan.excluded[PHONE_REASON]).toBe(0);
  });

  it('still reports the existing opt-out status before the phone list', () => {
    const plan = planCampaignExport([record('a', '3373050777', { status: 'opted_out' })], new Set(['3373050777']));
    expect(plan.excluded['Opted out']).toBe(1);
    expect(plan.excluded[PHONE_REASON]).toBe(0);
  });
});

describe('planCampaignExport clean list rules', () => {
  const NOW = new Date('2026-12-09T12:00:00Z');
  const DAY = 24 * 60 * 60 * 1000;

  it('leaves out anyone texted in the last 90 days and keeps older contacts', () => {
    const recent = record('recent', '3373050777', { lastContactedAt: new Date(NOW.getTime() - 30 * DAY).toISOString() });
    const old = record('old', '9413500116', { lastContactedAt: new Date(NOW.getTime() - 120 * DAY).toISOString() });
    const plan = planCampaignExport([recent, old], new Set(), NOW);
    expect(plan.included.map((r) => r.id)).toEqual(['old']);
    expect(plan.excluded['Texted in last 90 days']).toBe(1);
  });

  it('texts a verified owner on the primary number only', () => {
    const verified = record('v', '3373050777', {
      ownerVerification: 'verified',
      phoneList: [{ number: '3373050777', lineType: 'Mobile' }, { number: '9413500116', lineType: 'Mobile' }],
    } as Partial<LandRecord>);
    const plan = planCampaignExport([verified], new Set(), NOW);
    expect(plan.included[0].phone).toBe('3373050777');
  });
});
