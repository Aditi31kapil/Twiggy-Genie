import { useEffect, useState } from 'react';
import { authFetch } from '../lib/firebase.ts';

interface EvalRunRow {
  id: number;
  modelName: string;
  gstRate: string;
  clockTimeIst: string;
  totalIntents: number;
  passedIntents: number;
  violationCount: number;
  avgToolCalls: number;
  avgLatencyMs: number;
  promptTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
  startedAt: string;
}

interface EvalResultRow {
  id: number;
  intentId: number;
  intentText: string;
  passed: boolean;
  violations: string[];
  notes: string;
  toolCalls: number;
  latencyMs: number;
}

export function EvalsView() {
  const [runs, setRuns] = useState<EvalRunRow[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<number | null>(null);
  const [results, setResults] = useState<EvalResultRow[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    authFetch('/api/evals/runs')
      .then((r) => (r.ok ? r.json() : { runs: [] }))
      .then((data) => {
        const list = (data.runs ?? []) as EvalRunRow[];
        setRuns(list);
        if (list.length > 0) setSelectedRunId(list[0].id);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (!selectedRunId) return;
    authFetch(`/api/evals/runs/${selectedRunId}`)
      .then((r) => (r.ok ? r.json() : { results: [] }))
      .then((data) => {
        setResults((data.results ?? []) as EvalResultRow[]);
      });
  }, [selectedRunId]);

  const activeRun = runs.find((r) => r.id === selectedRunId) ?? null;

  return (
    <div className="mx-auto max-w-6xl space-y-6 px-6 py-8">
      <div className="border-b border-[#E5E2DC] pb-5">
        <h1 className="text-3xl font-medium tracking-tight text-[#171614]">Evaluation Runs</h1>
        <p className="mt-1 text-sm text-[#5C5852]">
          Recorded from <code className="font-mono text-xs text-[#171614]">npm run eval</code>{' '}
          (database-state and tool-call grading with fresh isolated users per intent).
        </p>
      </div>

      {loading ? (
        <p className="text-sm text-[#5C5852]">Loading evaluation history…</p>
      ) : runs.length === 0 ? (
        <div className="rounded-xl border border-[#E5E2DC] bg-white p-8 text-sm text-[#5C5852]">
          No evaluation runs recorded yet. Execute{' '}
          <code className="font-mono text-[#171614]">npm run eval</code> from the terminal to grade
          the dataset intents and record real token usage, GST rate, and violation counts.
        </div>
      ) : (
        <div className="space-y-6">
          <div className="flex flex-wrap gap-2">
            {runs.map((run) => (
              <button
                key={run.id}
                type="button"
                onClick={() => setSelectedRunId(run.id)}
                className={`rounded-lg border px-3.5 py-2 text-left text-xs transition ${
                  run.id === selectedRunId
                    ? 'border-[#0F5132] bg-white text-[#171614]'
                    : 'border-[#E5E2DC] bg-[#F1EFEA] text-[#5C5852]'
                }`}
              >
                <div className="font-mono font-medium">Run #{run.id} · {run.modelName}</div>
                <div className="mt-0.5 font-mono tabular-nums">
                  {run.passedIntents}/{run.totalIntents} passed · GST {Number(run.gstRate)}%
                </div>
              </button>
            ))}
          </div>

          {activeRun && (
            <div className="grid grid-cols-2 gap-4 rounded-xl border border-[#E5E2DC] bg-white p-5 sm:grid-cols-5">
              <div>
                <div className="text-xs text-[#5C5852]">Task Success</div>
                <div className="mt-1 font-mono text-xl font-medium tabular-nums text-[#0F5132]">
                  {activeRun.passedIntents}/{activeRun.totalIntents}
                </div>
              </div>
              <div>
                <div className="text-xs text-[#5C5852]">Violations</div>
                <div
                  className={`mt-1 font-mono text-xl font-medium tabular-nums ${
                    activeRun.violationCount === 0 ? 'text-[#0F5132]' : 'text-[#B91C1C]'
                  }`}
                >
                  {activeRun.violationCount}
                </div>
              </div>
              <div>
                <div className="text-xs text-[#5C5852]">Avg Tools / Latency</div>
                <div className="mt-1 font-mono text-base font-medium tabular-nums text-[#171614]">
                  {activeRun.avgToolCalls.toFixed(1)} · {Math.round(activeRun.avgLatencyMs)}ms
                </div>
              </div>
              <div>
                <div className="text-xs text-[#5C5852]">GST / Clock</div>
                <div className="mt-1 font-mono text-base font-medium tabular-nums text-[#171614]">
                  {Number(activeRun.gstRate)}% · {activeRun.clockTimeIst}
                </div>
              </div>
              <div>
                <div className="text-xs text-[#5C5852]">Tokens / Est. Cost</div>
                <div className="mt-1 font-mono text-base font-medium tabular-nums text-[#171614]">
                  {(activeRun.promptTokens + activeRun.completionTokens).toLocaleString()} · $
                  {activeRun.estimatedCostUsd.toFixed(4)}
                </div>
              </div>
            </div>
          )}

          <div className="overflow-x-auto rounded-xl border border-[#E5E2DC] bg-white">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#E5E2DC] bg-[#F8F7F4] text-[#5C5852]">
                <tr>
                  <th className="px-4 py-3 font-medium">Intent</th>
                  <th className="px-4 py-3 font-medium">Prompt</th>
                  <th className="px-4 py-3 font-medium">Result</th>
                  <th className="px-4 py-3 font-medium">Tools</th>
                  <th className="px-4 py-3 font-medium">Notes / Violations</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E2DC]">
                {results.map((r) => (
                  <tr key={r.id}>
                    <td className="px-4 py-3 font-mono tabular-nums text-[#5C5852]">#{r.intentId}</td>
                    <td className="max-w-xs px-4 py-3 text-[#171614]">{r.intentText}</td>
                    <td
                      className={`px-4 py-3 font-medium ${
                        r.passed ? 'text-[#0F5132]' : 'text-[#B91C1C]'
                      }`}
                    >
                      {r.passed ? 'PASS' : 'FAIL'}
                    </td>
                    <td className="px-4 py-3 font-mono tabular-nums text-[#5C5852]">
                      {r.toolCalls} · {r.latencyMs}ms
                    </td>
                    <td className="px-4 py-3 text-[#5C5852]">
                      {r.violations.length > 0 ? (
                        <span className="text-[#B91C1C]">{r.violations.join('; ')}</span>
                      ) : (
                        r.notes
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
