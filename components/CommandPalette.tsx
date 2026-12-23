"use client";

import React, { memo, useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useGuard } from "./GuardProvider.tsx";
import {
  fuzzyMatchNormalized,
  normalizeCommandText,
  type CommandAction,
} from "../lib/guard/commands.ts";
import { useAnnounce } from "../lib/guard/useAnnounce.ts";
import { helpHref } from "../lib/guard/helpLinks.ts";

// Commands that depend on no props are created once for the module instead of
// on every query change.
const DOC_COMMANDS: readonly CommandAction[] = [
  {
    id: "doc-spec",
    name: "View Documentation",
    category: "Docs",
    action: () => window.open("https://github.com/aigbagbobila/stellar-agent-guard-sdk", "_blank"),
  },
  {
    id: "doc-keyboard",
    name: "Keyboard & Screen-Reader Guide",
    category: "Docs",
    action: () => window.open(helpHref("keyboard"), "_blank", "noopener,noreferrer"),
  },
];

const NO_COMMANDS: readonly CommandAction[] = [];

interface SearchableCommand {
  command: CommandAction;
  normalizedName: string;
}

function CommandPaletteInnerImpl({
  router,
  guard,
  instances,
  selectGuard,
}: {
  router: { push: (url: string) => void };
  guard: string | null;
  instances: { guard: string; label: string }[];
  selectGuard: (guard: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  // The control that held focus when the palette opened. Closing the palette
  // (Escape, Ctrl/Cmd+K again, a backdrop click, or running a command) returns
  // focus there, so a keyboard user is not dropped at the top of the page.
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const announce = useAnnounce();

  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (e.key === "k" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  }, []);

  useEffect(() => {
    if (!open) return;
    const active = document.activeElement as HTMLElement | null;
    returnFocusRef.current = active && active !== document.body ? active : null;
    inputRef.current?.focus();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setQuery("");
    setActiveIndex(0);
    return () => {
      const target = returnFocusRef.current;
      returnFocusRef.current = null;
      // A command may have navigated or re-rendered the page; only a control
      // still in the document can take focus back.
      if (target?.isConnected) target.focus();
    };
  }, [open]);

  // Each group is memoized on only the values it uses, so typing in the search
  // box (which changes `query` on every keystroke) reuses these arrays and the
  // command objects instead of rebuilding the full list.
  const navigationCommands = useMemo<CommandAction[]>(
    () => [
      {
        id: "nav-console",
        name: "Go to Console",
        category: "Navigation",
        action: () => router.push("/"),
      },
      {
        id: "nav-configure",
        name: "Go to Configure",
        category: "Navigation",
        action: () => router.push("/configure"),
      },
    ],
    [router],
  );

  const guardCommands = useMemo<CommandAction[]>(() => {
    if (!guard) return [];
    return [
      {
        id: "act-copy",
        name: "Copy Guard Address",
        category: "Actions",
        action: () => navigator.clipboard.writeText(guard),
      },
      {
        id: "act-freeze",
        name: "Trigger Emergency Freeze",
        category: "Actions",
        action: () => alert("Emergency freeze triggered"),
      },
    ];
  }, [guard]);

  const guardSwitchCommands = useMemo<CommandAction[]>(
    () =>
      instances.map((inst) => ({
        id: `guard-${inst.guard}`,
        name: `Switch to ${inst.label} (${inst.guard.slice(0, 6)}...)`,
        category: "Guard",
        action: () => selectGuard(inst.guard),
      })),
    [instances, selectGuard],
  );

  const allCommands = useMemo<CommandAction[]>(() => {
    if (guardSwitchCommands.length === 0 && guardCommands.length === 0) {
      return [...navigationCommands, ...DOC_COMMANDS];
    }
    return [...navigationCommands, ...DOC_COMMANDS, ...guardCommands, ...guardSwitchCommands];
  }, [navigationCommands, guardCommands, guardSwitchCommands]);

  // Lowercasing and whitespace stripping happen once per command list, not once
  // per command per keystroke. While the palette is closed the list is not built.
  const searchableCommands = useMemo<SearchableCommand[]>(
    () =>
      allCommands.map((command) => ({
        command,
        normalizedName: normalizeCommandText(command.name),
      })),
    [allCommands],
  );

  const commands = useMemo<readonly CommandAction[]>(() => {
    if (!open) return NO_COMMANDS;
    if (!query) return allCommands;
    const normalizedQuery = normalizeCommandText(query);
    return searchableCommands
      .filter((entry) => fuzzyMatchNormalized(normalizedQuery, entry.normalizedName))
      .map((entry) => entry.command);
  }, [open, allCommands, query, searchableCommands]);

  const selectedIndex =
    commands.length === 0 ? -1 : Math.min(Math.max(activeIndex, 0), commands.length - 1);

  useEffect(() => {
    if (!open) return;
    const timeout = window.setTimeout(() => {
      announce(
        commands.length === 0
          ? "No commands found"
          : `${commands.length} command${commands.length === 1 ? "" : "s"} available`,
      );
    }, 300);
    return () => window.clearTimeout(timeout);
  }, [announce, commands.length, open]);

  const handleQueryChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setQuery(e.target.value);
    // Reset the highlight in the same update as the new query, so filtering
    // does not trigger a second render through an effect.
    setActiveIndex(0);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (commands.length > 0) setActiveIndex((i) => (i + 1) % commands.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (commands.length > 0) setActiveIndex((i) => (i - 1 + commands.length) % commands.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (commands[selectedIndex]) {
        commands[selectedIndex].action();
        setOpen(false);
      }
    }
  };

  useEffect(() => {
    if (!open) return;
    const activeEl = listRef.current?.children[selectedIndex] as HTMLElement | undefined;
    // scrollIntoView is absent in some test DOMs; calling it is best effort.
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex, open]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={() => setOpen(false)}>
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        style={{ padding: 0, marginTop: "10vh", alignSelf: "flex-start", maxWidth: "600px" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ padding: "12px" }}>
          <input
            ref={inputRef}
            value={query}
            onChange={handleQueryChange}
            onKeyDown={handleKeyDown}
            placeholder="Search commands..."
            role="combobox"
            aria-label="Search commands"
            aria-expanded={open}
            aria-controls="command-list"
            aria-haspopup="listbox"
            aria-autocomplete="list"
            aria-activedescendant={commands[selectedIndex]?.id}
            style={{
              fontSize: "16px",
              padding: "12px",
              border: "none",
              outline: "none",
              width: "100%",
              background: "transparent",
              borderBottom: "1px solid var(--line)",
            }}
          />
        </div>
        <ul
          id="command-list"
          ref={listRef}
          role="listbox"
          aria-label="Command results"
          style={{
            listStyle: "none",
            padding: "0 0 12px 0",
            margin: 0,
            maxHeight: "400px",
            overflowY: "auto",
          }}
        >
          {commands.map((cmd, i) => (
            <li
              key={cmd.id}
              id={cmd.id}
              role="option"
              aria-selected={i === selectedIndex}
              style={{
                padding: "10px 16px",
                cursor: "pointer",
                background: i === selectedIndex ? "var(--panel-2)" : "transparent",
                color: i === selectedIndex ? "var(--text)" : "var(--muted)",
              }}
              onClick={() => {
                cmd.action();
                setOpen(false);
              }}
              onMouseEnter={() => setActiveIndex(i)}
            >
              <div
                style={{
                  fontSize: "12px",
                  textTransform: "uppercase",
                  letterSpacing: "0.05em",
                  color: "var(--accent)",
                  marginBottom: "4px",
                }}
              >
                {cmd.category}
              </div>
              <div style={{ fontSize: "14px" }}>{cmd.name}</div>
            </li>
          ))}
          {commands.length === 0 && (
            <li role="presentation">
              <div style={{ padding: "16px", textAlign: "center", color: "var(--muted)" }}>
                No commands found.
              </div>
            </li>
          )}
        </ul>
      </div>
    </div>
  );
}

// Memoized so a parent re-render with the same props does not re-render the
// palette and rebuild its command index.
export const CommandPaletteInner = memo(CommandPaletteInnerImpl);

export function CommandPalette() {
  const router = useRouter();
  const { guard, instances, selectGuard } = useGuard();

  return (
    <CommandPaletteInner
      router={router}
      guard={guard}
      instances={instances}
      selectGuard={selectGuard}
    />
  );
}
