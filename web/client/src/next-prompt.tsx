import { useLayoutEffect, useRef, useState } from 'react';
import './next-prompt.css';

export function NextPrompt({ message, setMessage, generate }: {
  message: string;
  setMessage: (text: string) => void;
  generate: (signal: AbortSignal) => Promise<{ text: string }>;
}) {
  const draft = useRef(message);
  const generatedDraft = useRef<string | undefined>(undefined);
  const request = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [generated, setGenerated] = useState(false);
  const [suggestion, setSuggestion] = useState('');
  const [notice, setNotice] = useState('');

  useLayoutEffect(() => {
    draft.current = message;
    if (generatedDraft.current !== message) generatedDraft.current = undefined;
  }, [message]);
  useLayoutEffect(() => () => request.current?.abort(), []);

  async function requestSuggestion() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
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
      request.current = null;
      if (!controller.signal.aborted) setPending(false);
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

  return <div className="next-prompt">
    <div className="next-prompt-actions">
      <button type="button" disabled={pending} onClick={requestSuggestion}>
        {pending ? '正在生成…' : generated ? '重新生成建议' : '生成下一步建议'}
      </button>
      {notice && <span role="status">{notice}</span>}
    </div>
    {suggestion && <div className="next-prompt-preview">
      <p aria-live="polite">{suggestion}</p>
      <button type="button" disabled={pending} onClick={useSuggestion}>{message.trim() ? '附加到草稿' : '填入输入框'}</button>
    </div>}
  </div>;
}
