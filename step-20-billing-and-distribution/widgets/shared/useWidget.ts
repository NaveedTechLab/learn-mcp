// What every Stockroom widget shares: connect to the host with the STANDARD
// MCP Apps API (@modelcontextprotocol/ext-apps), take the host's theme, and
// receive the result of the tool that opened the widget.
//
// Nothing here is Claude-only or ChatGPT-only (no window.openai): the same
// page works in any host that implements MCP Apps (book lesson 20.9).
import { type App, useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";

/** The parts of a tool result a widget reads. */
export interface ToolResultLike {
  isError?: boolean;
  content?: ReadonlyArray<{ type: string; text?: string }>;
  structuredContent?: unknown;
}

/** The first text block of a result: our tools put a short summary or a recoverable error there. */
export function resultText(result: ToolResultLike): string {
  return result.content?.find((c) => c.type === "text")?.text ?? "";
}

export function useWidget<T>(name: string) {
  const [data, setData] = useState<T | null>(null);
  const [toolError, setToolError] = useState<string | null>(null);
  const [cancelled, setCancelled] = useState(false);
  // The arguments the model called the tool with (for example list_orders'
  // filters), so a "next page" or "switch view" call can reuse them.
  const [input, setInput] = useState<Record<string, unknown>>({});

  const { app, isConnected, error } = useApp({
    appInfo: { name: `stockroom-${name}`, version: "1.0.0" },
    capabilities: {},
    // Handlers are set BEFORE the handshake, so the result of the tool call
    // that opened this widget is never missed.
    onAppCreated: (created: App) => {
      created.ontoolresult = (result: ToolResultLike) => {
        if (result.isError) {
          setToolError(resultText(result) || "The tool returned an error.");
          return;
        }
        setToolError(null);
        setData((result.structuredContent ?? null) as T | null);
      };
      created.ontoolinput = (params: { arguments?: Record<string, unknown> }) => setInput(params.arguments ?? {});
      created.ontoolcancelled = () => setCancelled(true);
    },
  });

  // The host's CSS variables (colors, fonts, radius) and light/dark theme,
  // applied to this document and kept in step when the user switches theme.
  useHostStyles(app, app?.getHostContext());

  return { app, isConnected, connectError: error, data, setData, input, toolError, setToolError, cancelled };
}
