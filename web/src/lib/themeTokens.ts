/**
 * Altitude palette and WCAG AA-verified theme tokens for snxwboard.
 *
 * Four 180-degree altitude gradients (owner palette):
 * - Sunrise:      #FEE2CE -> #FDD2C7 -> #FCA3A4 -> #E78DA5
 * - Cloud Line:   #B7E3FB -> #ABE0FD -> #B7CAFA -> #E4C3EA
 * - Cruising:     #64C5FC -> #59B6FD -> #4B9EF4 -> #3A86EB
 * - Stratosphere: #6F96F0 -> #628DEC -> #626ACE -> #4854B7
 */
export const ALTITUDE_GRADIENTS = {
  sunrise: ['#FEE2CE', '#FDD2C7', '#FCA3A4', '#E78DA5'] as const,
  cloudLine: ['#B7E3FB', '#ABE0FD', '#B7CAFA', '#E4C3EA'] as const,
  cruising: ['#64C5FC', '#59B6FD', '#4B9EF4', '#3A86EB'] as const,
  stratosphere: ['#6F96F0', '#628DEC', '#626ACE', '#4854B7'] as const,
} as const;

export interface SignalToken {
  fg: string;
  bg: string;
  dot: string;
  border: string;
}

export interface ThemeTokens {
  canvas: string;
  surface: string;
  surfaceMuted: string;
  surfaceAccent: string;
  border: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  primaryButtonFg: string;
  secondaryButtonBg: string;
  secondaryButtonFg: string;
  approveButtonBg: string;
  approveButtonFg: string;
  reviseButtonBg: string;
  reviseButtonFg: string;
  linkFg: string;
  signals: {
    running: SignalToken;
    needsYou: SignalToken;
    shipped: SignalToken;
    failed: SignalToken;
  };
}

export const LIGHT_THEME_TOKENS: ThemeTokens = {
  canvas: '#F4F8FD',
  surface: '#FFFFFF',
  surfaceMuted: '#EDF3FC',
  surfaceAccent: '#FFF4ED',
  border: '#C7D7EC',
  textPrimary: '#0B1528',
  textSecondary: '#293954',
  textMuted: '#465873',
  primaryButtonFg: '#091326',
  secondaryButtonBg: '#101D38',
  secondaryButtonFg: '#F4F8FD',
  approveButtonBg: '#046C4E',
  approveButtonFg: '#FFFFFF',
  reviseButtonBg: '#9A3F06',
  reviseButtonFg: '#FFFFFF',
  linkFg: '#124DA3',
  signals: {
    running: {
      fg: '#124DA3',
      bg: '#E3F2FD',
      dot: '#2563EB',
      border: '#93C5FD',
    },
    needsYou: {
      fg: '#8C3B07',
      bg: '#FEF0DC',
      dot: '#C25E0A',
      border: '#F6B87A',
    },
    shipped: {
      fg: '#065F46',
      bg: '#DCFCE7',
      dot: '#059669',
      border: '#86EFAC',
    },
    failed: {
      fg: '#991B1B',
      bg: '#FEE2E2',
      dot: '#DC2626',
      border: '#FCA5A5',
    },
  },
};

export const DARK_THEME_TOKENS: ThemeTokens = {
  canvas: '#0B1026',
  surface: '#121936',
  surfaceMuted: '#182247',
  surfaceAccent: '#202B5C',
  border: '#2D3C73',
  textPrimary: '#F2F6FF',
  textSecondary: '#C8D6F7',
  textMuted: '#9BAFE3',
  primaryButtonFg: '#091326',
  secondaryButtonBg: '#E6EEFC',
  secondaryButtonFg: '#0B1026',
  approveButtonBg: '#065F46',
  approveButtonFg: '#ECFDF5',
  reviseButtonBg: '#92400E',
  reviseButtonFg: '#FEF3C7',
  linkFg: '#8CCBFF',
  signals: {
    running: {
      fg: '#85D0FF',
      bg: '#10264C',
      dot: '#64C5FC',
      border: '#2F5FA3',
    },
    needsYou: {
      fg: '#FCD34D',
      bg: '#33240F',
      dot: '#F59E0B',
      border: '#7C5318',
    },
    shipped: {
      fg: '#6EE7B7',
      bg: '#0E2E26',
      dot: '#34D399',
      border: '#1F6B56',
    },
    failed: {
      fg: '#FCA5A5',
      bg: '#3D1623',
      dot: '#F87171',
      border: '#883049',
    },
  },
};

export const THEME_TOKENS = {
  light: LIGHT_THEME_TOKENS,
  dark: DARK_THEME_TOKENS,
} as const;
