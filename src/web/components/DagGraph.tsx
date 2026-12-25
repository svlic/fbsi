/**
 * Interactive workflow DAG graph component rendering topological layers,
 * cubic Bézier dependency connectors, and clickable step nodes.
 */

import type { StepState } from "../../shared/contracts.js";
import { STATUS_LABELS } from "../api.js";

export interface DagGraphProps {
  steps: Record<string, StepState>;
  selected: string;
  onSelect: (stepKey: string) => void;
}

export function DagGraph({ steps, selected, onSelect }: DagGraphProps) {
  const keys = Object.keys(steps);
  const levels: Record<string, number> = {};
  const positions: Record<string, { x: number; y: number }> = {};
  const width = 950;

  const computeLevel = (key: string, seen = new Set<string>()): number => {
    if (levels[key] !== undefined) return levels[key];
    if (seen.has(key)) return 0;
    seen.add(key);
    const deps = steps[key]?.deps ?? [];
    const maxDep = deps.reduce(
      (acc, dep) => (steps[dep] ? Math.max(acc, computeLevel(dep, seen)) : acc),
      -1,
    );
    levels[key] = maxDep + 1;
    return levels[key];
  };

  for (const key of keys) {
    computeLevel(key);
  }

  for (const key of keys) {
    const level = levels[key];
    const peers = keys.filter((k) => levels[k] === level);
    const step = steps[key];
    const singleDepPos =
      peers.length === 1 && step.deps.length === 1 ? positions[step.deps[0]] : undefined;
    const x = singleDepPos ? singleDepPos.x : (width * (peers.indexOf(key) + 0.5)) / peers.length;
    const y = level * 104 + 36;
    positions[key] = { x, y };
  }

  const height = Math.max(120, ...Object.values(positions).map(({ y }) => y + 50));

  return (
    <div class="scroll">
      <div class="graph">
        <svg
          width={width}
          height={height}
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          aria-hidden="true"
        >
          {keys.flatMap((key) =>
            steps[key].deps
              .filter((dep) => positions[dep])
              .map((dep) => {
                const from = positions[dep];
                const to = positions[key];
                const d = `M${from.x} ${from.y + 35} C${from.x} ${from.y + 54} ${to.x} ${to.y - 54} ${to.x} ${to.y - 35}`;
                return <path key={`${dep}->${key}`} d={d} />;
              }),
          )}
        </svg>
        {keys.map((key) => {
          const step = steps[key];
          const pos = positions[key];
          const label = STATUS_LABELS[step.status] ?? step.status;
          const isSelected = key === selected;
          return (
            <button
              key={key}
              type="button"
              class={`node ${step.status}${isSelected ? " on" : ""}`}
              style={{
                top: `${pos.y - 35}px`,
                left: `${pos.x - 88}px`,
                borderColor: isSelected ? "var(--accent)" : undefined,
              }}
              onClick={() => onSelect(key)}
            >
              {step.title}
              <small>
                {step.role} · <span class={`badge ${step.status}`}>{label}</span>
              </small>
            </button>
          );
        })}
      </div>
    </div>
  );
}
