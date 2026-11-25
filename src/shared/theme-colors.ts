export const EMAP_THEME_COLORS = {
  foreground: 'var(--emap-foreground)',
  primary: 'var(--emap-primary)',
  muted: 'var(--emap-muted)',
  selection: 'var(--emap-selection-bg)',
  destructive: 'var(--emap-destructive)',
} as const;

export const EMAP_THEME_FALLBACKS = {
  foreground: 'oklch(0.2500 0.0100 149)',
  primary: 'oklch(0.6270 0.1940 149)',
  muted: 'oklch(0.9700 0.0020 149)',
  selection: 'oklch(0.9500 0.0300 149)',
  destructive: 'oklch(0.6000 0.1800 25)',
} as const;

export type ThemeColorRole = keyof typeof EMAP_THEME_COLORS;

const THEME_TOKEN_ROLES: Record<string, ThemeColorRole> = {
  [EMAP_THEME_COLORS.foreground]: 'foreground',
  [EMAP_THEME_COLORS.primary]: 'primary',
  [EMAP_THEME_COLORS.muted]: 'muted',
  [EMAP_THEME_COLORS.selection]: 'selection',
  [EMAP_THEME_COLORS.destructive]: 'destructive',
};
const THEME_ROLE_VARIABLES: Record<ThemeColorRole, readonly string[]> = {
  foreground: ['--foreground', '--emap-foreground'],
  primary: ['--primary', '--emap-primary', '--emap-accent'],
  muted: ['--muted', '--emap-muted'],
  selection: ['--selection-bg', '--emap-selection-bg'],
  destructive: ['--destructive', '--emap-destructive', '--emap-danger'],
};

const CSS_VARIABLE = /^var\(\s*(--[\w-]+)\s*(?:,\s*(.+))?\)$/s;
const MAX_VARIABLE_DEPTH = 16;

export function resolveThemeColor(
  value: string,
  fallback: string,
  readVariable: (name: string) => string,
): string {
  let candidate = value.trim();
  const seen = new Set<string>();

  for (let depth = 0; depth < MAX_VARIABLE_DEPTH; depth++) {
    const match = CSS_VARIABLE.exec(candidate);
    if (!match) return candidate || fallback;
    const [, name, inlineFallback] = match;
    if (seen.has(name)) return fallback;
    seen.add(name);
    candidate = readVariable(name).trim() || inlineFallback?.trim() || fallback;
  }

  return fallback;
}

export function themeRoleForColor(value: string, defaultRole: ThemeColorRole): ThemeColorRole {
  return Object.hasOwn(THEME_TOKEN_ROLES, value) ? THEME_TOKEN_ROLES[value]! : defaultRole;
}

export function resolveRendererColor(
  color: string,
  role: ThemeColorRole,
  readVariable: (name: string) => string,
): string {
  const token = EMAP_THEME_COLORS[role];
  return resolveThemeColor(color, EMAP_THEME_FALLBACKS[role], (name) => {
    if (color !== token || name !== token.slice(4, -1)) return readVariable(name);
    for (const alias of THEME_ROLE_VARIABLES[role]) {
      const value = readVariable(alias).trim();
      if (value) return value;
    }
    return '';
  });
}
