import { Check, Copy } from "lucide-react";
import mermaid from "mermaid";
import { isValidElement, memo, useEffect, useId, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";

let mermaidInitialized = false;
function ensureMermaid() {
  if (mermaidInitialized) return;
  mermaidInitialized = true;
  mermaid.initialize({
    startOnLoad: false,
    theme: "dark",
    themeVariables: {
      primaryColor: "#064e3b",
      primaryTextColor: "#ecfdf5",
      primaryBorderColor: "#10b981",
      lineColor: "#6ee7b7",
      secondaryColor: "#18181b",
      tertiaryColor: "#09090b",
    },
    securityLevel: "strict",
  });
}

function MermaidDiagram({ source }: { source: string }) {
  const rawId = useId().replace(/[^a-zA-Z0-9]/g, "");
  const [svg, setSvg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    ensureMermaid();
    void mermaid
      .render(`mmd_${rawId}_${Date.now()}`, source.trim())
      .then((res) => {
        if (active) {
          setSvg(res.svg);
          setErr(null);
        }
      })
      .catch((e) => {
        if (active) {
          setSvg(null);
          setErr(e instanceof Error ? e.message : "Invalid Mermaid diagram");
        }
      });
    return () => {
      active = false;
    };
  }, [rawId, source]);

  if (err) {
    return (
      <div className="my-2 rounded-lg border border-zinc-800 bg-zinc-950 p-2.5">
        <div className="mb-1 text-[10px] font-mono text-amber-400">Mermaid preview error: {err}</div>
        <pre className="overflow-x-auto font-mono text-xs text-zinc-300">{source}</pre>
      </div>
    );
  }
  if (!svg) {
    return (
      <div className="my-2 rounded-lg border border-zinc-800 bg-zinc-950 p-3 text-xs text-zinc-400">
        Rendering diagram…
      </div>
    );
  }
  return (
    <div
      className="my-2 overflow-x-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 [&_svg]:mx-auto [&_svg]:max-w-full"
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return "";
}

function CodeBlockFrame({
  language,
  rawCode,
  children,
}: {
  language: string;
  rawCode: string;
  children: ReactNode;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(rawCode);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      // Ignore clipboard failures
    }
  };

  if (language === "mermaid") {
    return <MermaidDiagram source={rawCode} />;
  }

  return (
    <div className="my-2.5 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950">
      <div className="flex items-center justify-between border-b border-zinc-800/90 bg-zinc-900/70 px-3 py-1 text-[11px]">
        <span className="font-mono text-zinc-400">{language || "code"}</span>
        <button
          type="button"
          onClick={() => void handleCopy()}
          className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] text-zinc-400 hover:bg-zinc-800 hover:text-emerald-300"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-emerald-400" />
              Copied
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              Copy
            </>
          )}
        </button>
      </div>
      <div className="overflow-x-auto p-3">{children}</div>
    </div>
  );
}

const REMARK_PLUGINS = [remarkGfm, remarkMath];
const REHYPE_PLUGINS: [typeof rehypeKatex, [typeof rehypeHighlight, { detect: boolean; ignoreMissing: boolean }]] = [
  rehypeKatex,
  [rehypeHighlight, { detect: false, ignoreMissing: true }],
];

export const MarkdownView = memo(function MarkdownView({ content }: { content: string }) {
  return (
    <div className="md-body break-words">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={{
          pre({ children }) {
            const child = isValidElement<{ className?: string; children?: ReactNode }>(children)
              ? children
              : null;
            const cls = child?.props.className ?? "";
            const langMatch = /language-([a-zA-Z0-9_+-]+)/.exec(cls);
            const language = langMatch ? langMatch[1].toLowerCase() : "";
            const rawCode = extractText(child?.props.children ?? children).replace(/\n$/, "");
            return (
              <CodeBlockFrame language={language} rawCode={rawCode}>
                <pre>{children}</pre>
              </CodeBlockFrame>
            );
          },
          a({ href, children }) {
            return (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
