import { describe, expect, it, vi } from 'vitest';

vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {} });

const { applySmartTranslation } = await import('../src/config/constants.js');

describe('Smart translation', () => {
  it('translates the complete truck-type filter label in both directions', () => {
    document.body.innerHTML = '<span>All Truck Types</span>';

    applySmartTranslation('th');
    expect(document.querySelector('span').textContent).toBe('รถทุกประเภท');

    applySmartTranslation('en');
    expect(document.querySelector('span').textContent).toBe('All Truck Types');
  });
});
