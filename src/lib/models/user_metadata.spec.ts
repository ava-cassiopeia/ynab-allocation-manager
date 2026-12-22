import {hasTimeRemaining} from './user_metadata';

const MINUTE = 1000 * 60;

describe('hasTimeRemaining()', () => {
  it('is true when the token outlasts the minimum', () => {
    const token = {expires_at: Date.now() + 60 * MINUTE};
    expect(hasTimeRemaining(token, 30 * MINUTE)).toBeTrue();
  });

  it('is false when the token expires within the minimum', () => {
    const token = {expires_at: Date.now() + 10 * MINUTE};
    expect(hasTimeRemaining(token, 30 * MINUTE)).toBeFalse();
  });

  it('is false when the token expired long ago', () => {
    const token = {expires_at: Date.now() - 180 * MINUTE};
    expect(hasTimeRemaining(token, 30 * MINUTE)).toBeFalse();
  });

  it('is false when the token has no recorded expiry', () => {
    expect(hasTimeRemaining({}, 30 * MINUTE)).toBeFalse();
  });
});
