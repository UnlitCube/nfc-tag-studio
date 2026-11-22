// Requests of another application (`nfcts` commands) that this app's window ran
// (design-cli-delta 変更 C.3, PUSH_CHANNELS.externalOp). Owner: cli-shell (担当 1).
//
// The operator is told with the store's toasts:
//  - a write request: 'start' -> "another application is writing" (keep the tag placed),
//    'end' -> written / may be half-written (20-23) / not written / cancelled.
//  - a read-only request: nothing (it changes nothing on the tag; the screens' documents
//    are not touched either, D15).
// The event never carries a secret or the tag's data (I4): only the command, the kind,
// the UID and the result code.
import { useEffect } from 'react';
import type { ExternalOpEvent } from '@shared/api';
import { cliMessage, exitCodeOf, exitMeaning } from '@shared/cli';
import type { LanguageSetting } from '@shared/types';
import { api } from './api';
import { formatUid, idName, kindLabel } from './format';
import { useAppStore, type Toast } from '../store/app';
import { translate, type MsgKey } from '../i18n';

type T = (key: MsgKey, vars?: Record<string, string | number>) => string;

function targetText(e: ExternalOpEvent, t: T): string | null {
  if (!e.uid) return e.kind ? kindLabel(e.kind) : null;
  return t('externalOp.target', { kind: kindLabel(e.kind ?? null), idName: idName(e.kind ?? null), uid: formatUid(e.uid) });
}

/** The toast for one event, or null (read-only requests, unknown phases). Pure (tests). */
export function externalOpToast(e: ExternalOpEvent, lang: LanguageSetting): Omit<Toast, 'id'> | null {
  if (!e.writes) return null;
  const t: T = (key, vars) => translate(lang, key, vars);
  const technical = `nfcts ${e.command}${e.code ? ` · ${e.code}` : ''}`;
  if (e.phase === 'start') {
    return { tone: 'info', title: t('externalOp.start.title'), detail: t('externalOp.start.detail'), technical };
  }
  if (e.phase !== 'end') return null;
  const target = targetText(e, t);
  const code = e.code ?? null;
  if (code === null && e.ok !== false) {
    return {
      tone: 'ok',
      title: t('externalOp.done.title'),
      ...(target ? { detail: t('externalOp.done.detail', { target }) } : {}),
      technical,
    };
  }
  if (code === 'CANCELLED') {
    return { tone: 'info', title: t('externalOp.cancelled.title'), detail: t('externalOp.cancelled.detail'), technical };
  }
  const reason = code ? cliMessage(code, lang) : '';
  const detail = [target, reason].filter(Boolean).join('\n');
  // 20-23 (or a write whose outcome is unknown): the tag may hold part of the data.
  const maybeWritten = (code !== null && exitMeaning(exitCodeOf(code)) === 'check-tag') || e.wrote === 'partial' || e.wrote === 'unknown';
  if (maybeWritten) {
    return { tone: 'danger', title: t('externalOp.check.title'), ...(detail ? { detail } : {}), technical, timeoutMs: 0 };
  }
  return { tone: 'warn', title: t('externalOp.failed.title'), ...(detail ? { detail } : {}), technical };
}

/** Subscribes once (App.tsx). A preload without the channel (older build) is ignored. */
export function useExternalOps(): void {
  useEffect(() => {
    const subscribe = (api as Partial<typeof api>).onExternalOp;
    if (typeof subscribe !== 'function') return undefined;
    return subscribe((e: ExternalOpEvent) => {
      const st = useAppStore.getState();
      const toast = externalOpToast(e, st.settings.language);
      if (toast) st.toast(toast);
    });
  }, []);
}
