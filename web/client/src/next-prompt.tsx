import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Lightbulb, LoaderCircle } from 'lucide-react';
import './next-prompt.css';

const mobileHintKey = 'next-prompt-mobile-hint-seen';

export function NextPrompt({ scope, sessionId, seenTurns, isMobile, message, setMessage, generate, children }: {
  scope: string | null;
  sessionId: string;
  seenTurns: Map<string, string>;
  isMobile: boolean;
  message: string;
  setMessage: (text: string) => void;
  generate: (signal: AbortSignal) => Promise<{ text: string }>;
  children: (button: ReactNode, feedback: ReactNode) => ReactNode;
}) {
  const draft = useRef(message);
  const generatedDraft = useRef<string | undefined>(undefined);
  const request = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [generated, setGenerated] = useState(false);
  const [mobileHint, setMobileHint] = useState(false);
  const hintSeen = useRef(false);
  const [suggestion, setSuggestion] = useState('');
  const [notice, setNotice] = useState('');

  useLayoutEffect(() => {
    draft.current = message;
    if (generatedDraft.current !== message) generatedDraft.current = undefined;
  }, [message]);
  useLayoutEffect(() => {
    generatedDraft.current = undefined;
    setPending(false);
    setGenerated(false);
    setSuggestion('');
    setNotice('');
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [scope]);
  const showHint = Boolean(scope && isMobile);
  useEffect(() => {
    if (!showHint || hintSeen.current) return;
    hintSeen.current = true;
    try {
      if (localStorage.getItem(mobileHintKey)) return;
      localStorage.setItem(mobileHintKey, '1');
    } catch { /* 页面内仍只提示一次。 */ }
    setMobileHint(true);
    const timer = window.setTimeout(() => setMobileHint(false), 5000);
    return () => {
      window.clearTimeout(timer);
      setMobileHint(false);
    };
  }, [showHint]);

  async function requestSuggestion() {
    if (request.current || !scope) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    seenTurns.set(sessionId, scope);
    setMobileHint(false);
    setNotice('');
    try {
      const { text } = await generate(controller.signal);
      if (controller.signal.aborted) return;
      setGenerated(true);
      if (!text) {
        setNotice('这一轮没有生成建议');
      } else if (!draft.current.trim() || draft.current === generatedDraft.current) {
        generatedDraft.current = text;
        setMessage(text);
        setSuggestion('');
        setNotice('建议已填入输入框');
      } else {
        setSuggestion(text);
      }
    } catch (error) {
      if (!controller.signal.aborted) setNotice(error instanceof Error ? error.message : '生成建议失败，请重试');
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPending(false);
      }
    }
  }

  function useSuggestion() {
    if (message.trim()) setMessage(message + '\n\n' + suggestion);
    else {
      generatedDraft.current = suggestion;
      setMessage(suggestion);
    }
    setSuggestion('');
    setNotice('建议已填入输入框');
  }

  const label = pending ? '正在生成下一步建议' : generated ? '重新生成建议' : '生成下一步建议';
  const button = <button type="button" className={`icon-button next-prompt-button${seenTurns.get(sessionId) !== scope ? ' highlighted' : ''}`}
    aria-label={label} title={label} disabled={pending} onClick={requestSuggestion}>
    {pending ? <LoaderCircle size={18}/> : <Lightbulb size={18}/>}
  </button>;
  const feedback = (mobileHint || pending || notice || suggestion) && <div className="next-prompt-feedback">
    {(mobileHint || pending || notice) && <div role="status">{pending ? '正在生成下一步建议…' : notice || '点灯泡生成下一步建议'}</div>}
    {suggestion && <div className="next-prompt-preview">
      <p aria-live="polite">{suggestion}</p>
      <button type="button" disabled={pending} onClick={useSuggestion}>{message.trim() ? '附加到草稿' : '填入输入框'}</button>
    </div>}
  </div>;
  return children(scope ? button : null, scope ? feedback : null);
}
