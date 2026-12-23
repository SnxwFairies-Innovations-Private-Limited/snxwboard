import type { EdgeRole } from './types';
import { sanitizeApiBaseUrl } from './security';
import { defaultApiUrl } from './snxwbox';

export type BoardView = 'mine' | 'company' | 'full';
export type TeamAccess = BoardView | 'none';

export const ACCESS_CHOICES: { id: TeamAccess; label: string; help: string }[] = [
  { id: 'none', label: 'No sign-in', help: 'Cannot open the board' },
  { id: 'mine', label: 'My work only', help: 'Their own tasks and tests, in the simple view' },
  { id: 'company', label: 'All company tasks', help: 'Every task for every company, without the software side' },
  { id: 'full', label: 'Full board', help: 'Everything, including pull requests, releases and ops' },
];

export interface Me {
  handle: string;
  role: EdgeRole;
  board_view: BoardView;
  person: string | null;
}

export interface TeamMember {
  person: string;
  handle: string;
  role: EdgeRole;
  board_view: BoardView;
  status: 'active' | 'invited' | 'none';
}

export interface SignInInvite {
  code: string;
  expires_at: string;
}

export interface TeamAccessResult {
  member: TeamMember | null;
  invite: SignInInvite | null;
}

export interface TeamApi {
  getTeam(): Promise<TeamMember[]>;
  setTeamAccess(person: string, view: TeamAccess): Promise<TeamAccessResult>;
  createSignInLink(person: string): Promise<SignInInvite>;
}

export const TEAM_PATH = '/team';

export function isTeamPath(pathname: string): boolean {
  return pathname.replace(/\/+$/, '') === TEAM_PATH;
}

export function teamApiUrl(): string {
  const configured = (import.meta.env?.VITE_SNXWBOARD_API_URL as string | undefined)?.trim();
  return (configured && sanitizeApiBaseUrl(configured)) || defaultApiUrl();
}

export function buildSignInUrl(origin: string, code: string): string {
  return `${origin}${TEAM_PATH}#invite=${encodeURIComponent(code)}`;
}

export function readInviteCode(hash: string): string | null {
  return new URLSearchParams(hash.replace(/^#/, '')).get('invite')?.trim() || null;
}

export function buildInviteMessage(person: string, url: string): string {
  return `Hi ${person}, here is your task board. Open this link once to sign in:\n${url}\nIt works for 7 days and for one person only.`;
}
