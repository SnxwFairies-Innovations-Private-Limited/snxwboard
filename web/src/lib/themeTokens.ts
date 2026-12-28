export const ALTITUDE_GRADIENTS = {
  sunrise: ['#FEE2CE', '#FDD2C7', '#FCA3A4', '#E78DA5'] as const,
  cloudLine: ['#B7E3FB', '#ABE0FD', '#B7CAFA', '#E4C3EA'] as const,
  cruising: ['#64C5FC', '#59B6FD', '#4B9EF4', '#3A86EB'] as const,
  stratosphere: ['#6F96F0', '#628DEC', '#626ACE', '#4854B7'] as const,
} as const;

interface SignalToken {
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

const LIGHT_THEME_TOKENS: ThemeTokens = {
  canvas: '#F7F6F2',
  surface: '#FFFFFF',
  surfaceMuted: '#EFEDE7',
  surfaceAccent: '#F5EFE6',
  border: '#D8D4CA',
  textPrimary: '#141413',
  textSecondary: '#3A3833',
  textMuted: '#59564F',
  primaryButtonFg: '#0E0E0D',
  secondaryButtonBg: '#1A1A18',
  secondaryButtonFg: '#F7F6F2',
  approveButtonBg: '#046C4E',
  approveButtonFg: '#FFFFFF',
  reviseButtonBg: '#9A3F06',
  reviseButtonFg: '#FFFFFF',
  linkFg: '#1D4F91',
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

const DARK_THEME_TOKENS: ThemeTokens = {
  canvas: '#0E0E0D',
  surface: '#161615',
  surfaceMuted: '#1F1F1D',
  surfaceAccent: '#2A2824',
  border: '#34322E',
  textPrimary: '#F4F1EA',
  textSecondary: '#D0CCC3',
  textMuted: '#A9A49A',
  primaryButtonFg: '#0E0E0D',
  secondaryButtonBg: '#EDEAE3',
  secondaryButtonFg: '#141413',
  approveButtonBg: '#065F46',
  approveButtonFg: '#ECFDF5',
  reviseButtonBg: '#92400E',
  reviseButtonFg: '#FEF3C7',
  linkFg: '#9EC5FF',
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
