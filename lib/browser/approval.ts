/**
 * Pure approval rules for browser mode: which actions are risky enough to ask the user first.
 * Reading, scrolling, clicking ordinary controls and playing media run freely.
 */
import { originOf } from './site';

export interface ElementInfo {
  tag: string;
  name: string;
  isSubmit: boolean;
  inForm: boolean;
  fieldKind: 'password' | 'payment' | 'other';
  href: string | null;
}

export type BrowserAction =
  | { tool: 'click'; el: ElementInfo | null }
  | { tool: 'type'; el: ElementInfo | null; submit: boolean }
  | { tool: 'key'; key: string; focus: ElementInfo | null }
  | { tool: 'navigate'; url: string };

const label = (el: ElementInfo) => (el.name ? `"${el.name}"` : `a ${el.tag}`);

/** Reasons the user must approve this action on a page at currentOrigin. Empty: no approval needed. */
export function browserApprovalReasons(action: BrowserAction, currentOrigin: string | null): string[] {
  const out: string[] = [];
  const leaves = (url: string | null) => {
    const target = originOf(url);
    return !!target && !!currentOrigin && target !== currentOrigin ? target : null;
  };
  switch (action.tool) {
    case 'click': {
      const el = action.el;
      if (!el) break;
      if (el.isSubmit) out.push(`Submits a form (${label(el)})`);
      const to = leaves(el.href);
      if (to) out.push(`Opens ${to}, leaving ${currentOrigin}`);
      break;
    }
    case 'type': {
      const el = action.el;
      if (el?.fieldKind === 'password') out.push('Types into a password field');
      if (el?.fieldKind === 'payment') out.push('Types into a payment field');
      if (action.submit) out.push('Submits the form after typing');
      break;
    }
    case 'key':
      if (action.key === 'Enter' && action.focus?.inForm) out.push('Presses Enter in a form, which submits it');
      if (action.focus?.fieldKind === 'password' || action.focus?.fieldKind === 'payment') {
        out.push(`Sends a key to a ${action.focus.fieldKind} field`);
      }
      break;
    case 'navigate': {
      const to = leaves(action.url);
      if (to) out.push(`Opens ${to}, leaving ${currentOrigin}`);
      break;
    }
  }
  return out;
}

const GRANT = 'Needs access to ';

/** The approval reason that asks the user to grant the extension access to a site. */
export const grantReason = (origin: string) => `${GRANT}${origin}`;

/** The origin an approval reason asks access for, or null if it doesn't. */
export function grantOriginFromReason(reason: string | undefined | null): string | null {
  if (!reason) return null;
  const m = /Needs access to (https?:\/\/[^\s/]+?)\.?(?:\s|$)/.exec(reason);
  return m ? m[1] : null;
}

/** Grant request first (it is what the button does), then the risks. */
export function joinReasons(grantOrigin: string | null, risks: string[]): string | null {
  const all = [...(grantOrigin ? [grantReason(grantOrigin)] : []), ...risks];
  return all.length ? all.join('. ') : null;
}
