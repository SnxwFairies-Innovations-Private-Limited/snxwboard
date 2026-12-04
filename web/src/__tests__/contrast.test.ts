import { describe, expect, it } from 'vitest';
import { ALTITUDE_GRADIENTS, THEME_TOKENS, type ThemeTokens } from '../lib/themeTokens';

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) {
    throw new Error(`Invalid hex color: ${hex}`);
  }
  const n = Number.parseInt(clean, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function channelLuminance(channel255: number): number {
  const s = channel255 / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b);
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

const WCAG_AA_NORMAL_TEXT = 4.5;

function assertThemeContrast(name: string, tokens: ThemeTokens) {
  const surfaces = [
    ['canvas', tokens.canvas],
    ['surface', tokens.surface],
    ['surfaceMuted', tokens.surfaceMuted],
    ['surfaceAccent', tokens.surfaceAccent],
  ] as const;

  const textTokens = [
    ['textPrimary', tokens.textPrimary],
    ['textSecondary', tokens.textSecondary],
    ['textMuted', tokens.textMuted],
    ['linkFg', tokens.linkFg],
  ] as const;

  for (const [fgName, fgHex] of textTokens) {
    for (const [bgName, bgHex] of surfaces) {
      const ratio = contrastRatio(fgHex, bgHex);
      expect(
        ratio,
        `${name} ${fgName} (${fgHex}) on ${bgName} (${bgHex}) = ${ratio.toFixed(2)}:1`,
      ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
    }
  }

  // Primary Cruising gradient buttons must pass AA on every gradient stop.
  for (const stop of ALTITUDE_GRADIENTS.cruising) {
    const ratio = contrastRatio(tokens.primaryButtonFg, stop);
    expect(
      ratio,
      `${name} primaryButtonFg (${tokens.primaryButtonFg}) on cruising stop (${stop}) = ${ratio.toFixed(2)}:1`,
    ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
  }

  // Secondary, Approve, and Revise solid action controls.
  expect(contrastRatio(tokens.secondaryButtonFg, tokens.secondaryButtonBg)).toBeGreaterThanOrEqual(
    WCAG_AA_NORMAL_TEXT,
  );
  expect(contrastRatio(tokens.approveButtonFg, tokens.approveButtonBg)).toBeGreaterThanOrEqual(
    WCAG_AA_NORMAL_TEXT,
  );
  expect(contrastRatio(tokens.reviseButtonFg, tokens.reviseButtonBg)).toBeGreaterThanOrEqual(
    WCAG_AA_NORMAL_TEXT,
  );

  // All four state signal tokens must pass AA on both their own badge background and main surface.
  for (const [signalName, sig] of Object.entries(tokens.signals)) {
    const onOwnBg = contrastRatio(sig.fg, sig.bg);
    expect(
      onOwnBg,
      `${name} signal.${signalName} (${sig.fg}) on signal bg (${sig.bg}) = ${onOwnBg.toFixed(2)}:1`,
    ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);

    const onSurface = contrastRatio(sig.fg, tokens.surface);
    expect(
      onSurface,
      `${name} signal.${signalName} (${sig.fg}) on surface (${tokens.surface}) = ${onSurface.toFixed(2)}:1`,
    ).toBeGreaterThanOrEqual(WCAG_AA_NORMAL_TEXT);
  }
}

describe('altitude palette and WCAG AA contrast tokens', () => {
  it('matches the four owner altitude gradients exactly', () => {
    expect(ALTITUDE_GRADIENTS.sunrise).toEqual(['#FEE2CE', '#FDD2C7', '#FCA3A4', '#E78DA5']);
    expect(ALTITUDE_GRADIENTS.cloudLine).toEqual(['#B7E3FB', '#ABE0FD', '#B7CAFA', '#E4C3EA']);
    expect(ALTITUDE_GRADIENTS.cruising).toEqual(['#64C5FC', '#59B6FD', '#4B9EF4', '#3A86EB']);
    expect(ALTITUDE_GRADIENTS.stratosphere).toEqual(['#6F96F0', '#628DEC', '#626ACE', '#4854B7']);
  });

  it('passes WCAG AA (>= 4.5:1) for all text, controls, and signals in light theme', () => {
    assertThemeContrast('light', THEME_TOKENS.light);

    // Cloud Line brand mark text contrast across all four stops.
    for (const stop of ALTITUDE_GRADIENTS.cloudLine) {
      expect(contrastRatio(THEME_TOKENS.light.primaryButtonFg, stop)).toBeGreaterThanOrEqual(
        WCAG_AA_NORMAL_TEXT,
      );
    }
  });

  it('passes WCAG AA (>= 4.5:1) for all text, controls, and signals in dark theme', () => {
    assertThemeContrast('dark', THEME_TOKENS.dark);
  });
});
