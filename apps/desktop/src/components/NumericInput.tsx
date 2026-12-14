import { useEffect, useState } from "react";

interface NumericInputProps {
  value: number;
  onCommit: (next: number) => void;
  min?: number;
  max?: number;
  disabled?: boolean;
  className?: string;
  title?: string;
  placeholder?: string;
}

/**
 * Friction-free numeric text input: lets the user freely backspace, clear, and
 * type partial numbers without snapping back mid-keystroke. Commits live when
 * valid within [min, max], and clamps/restores only on blur or Enter.
 */
export function NumericInput({
  value,
  onCommit,
  min,
  max,
  disabled,
  className,
  title,
  placeholder,
}: NumericInputProps) {
  const [text, setText] = useState<string>(() => String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) {
      setText(String(value));
    }
  }, [value, focused]);

  const clamp = (n: number) => {
    let out = Math.trunc(n);
    if (min !== undefined && out < min) out = min;
    if (max !== undefined && out > max) out = max;
    return out;
  };

  const commitFinal = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "-") {
      setText(String(value));
      return;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      setText(String(value));
      return;
    }
    const clamped = clamp(parsed);
    setText(String(clamped));
    if (clamped !== value) {
      onCommit(clamped);
    }
  };

  return (
    <input
      type="text"
      inputMode="numeric"
      disabled={disabled}
      title={title}
      placeholder={placeholder}
      value={text}
      onFocus={(e) => {
        setFocused(true);
        // Keep current text synced on focus entry
        setText(String(value));
        e.currentTarget.select();
      }}
      onChange={(e) => {
        const nextRaw = e.target.value;
        const allowNeg = min !== undefined && min < 0;
        const pattern = allowNeg ? /^-?\d*$/ : /^\d*$/;
        if (!pattern.test(nextRaw)) return;
        setText(nextRaw);
        if (nextRaw !== "" && nextRaw !== "-") {
          const parsed = Number(nextRaw);
          if (
            Number.isFinite(parsed) &&
            (min === undefined || parsed >= min) &&
            (max === undefined || parsed <= max)
          ) {
            onCommit(Math.trunc(parsed));
          }
        }
      }}
      onBlur={() => {
        setFocused(false);
        commitFinal(text);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.currentTarget.blur();
        } else if (e.key === "Escape") {
          setText(String(value));
          setFocused(false);
          e.currentTarget.blur();
        }
      }}
      className={className}
    />
  );
}
