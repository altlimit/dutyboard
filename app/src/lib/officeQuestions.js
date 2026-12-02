import { inject, provide, shallowReactive, watch } from "vue";
import { query } from "./altengine.js";

const key = Symbol("officeQuestions");

async function readQuestion(dutyId) {
  const res = await query("threads", {
    where: [{ field: "duty_id", op: "=", value: dutyId }],
    order: [{ field: "created_at", dir: "desc" }],
    limit: 10,
  });
  for (const { data } of res.documents || []) {
    if (data.kind === "resolution") break;
    if (data.kind === "question") return { message: data.message, options: data.metadata?.suggested_options || [] };
  }
  return { options: [] };
}

function sameQuestion(before, current) {
  // An edit can change updated_at while the same question is still waiting. A new
  // claim or resolution distinguishes later questions even when the wording repeats.
  return !!current && before.project_id === current.project_id && before.claimed_at === current.claimed_at
    && before.resolved_at === current.resolved_at && before.last_question === current.last_question;
}

/** The floor and its desk share the same question reads for as long as the question is waiting. */
export function provideOfficeQuestions(asking) {
  const entries = shallowReactive(new Map());
  // The same question can be on the floor and in a drawer that closes during the write.
  const answers = shallowReactive(new Map());

  function get(duty) {
    const entry = entries.get(duty.key);
    const readFor = entry?.duty;
    return readFor && readFor.project_id === duty.project_id && readFor.updated_at === duty.updated_at
      && readFor.last_question === duty.last_question ? entry : undefined;
  }

  watch(asking, (duties) => {
    const current = new Set(duties.filter(get).map((duty) => duty.key));
    for (const id of entries.keys()) {
      if (!current.has(id)) entries.delete(id);
    }
    const waiting = new Map(duties.map((duty) => [duty.key, duty]));
    for (const [id, answer] of answers) {
      if (answer.status === "accepted" && !sameQuestion(answer.duty, waiting.get(id))) answers.delete(id);
    }
  });

  function beginAnswer(duty) {
    const id = duty.key;
    if (answers.has(id)) return null;
    answers.set(id, { duty, status: "sending" });
    return (accepted) => {
      // A read may have reconciled the question while the response was still in flight.
      const waiting = asking.value.find((row) => row.key === id);
      if (accepted && sameQuestion(duty, waiting)) answers.set(id, { duty, status: "accepted" });
      else answers.delete(id);
    };
  }

  async function load(duty) {
    const cached = get(duty);
    if (cached?.loading || cached?.details) return;
    const entry = shallowReactive({ duty, loading: true, details: null, error: "" });
    entries.set(duty.key, entry);
    try {
      entry.details = await readQuestion(duty.key);
    } catch (err) {
      entry.error = err.message;
    } finally {
      entry.loading = false;
    }
  }

  provide(key, { get, load, beginAnswer, answerStatus: (id) => answers.get(id)?.status });
}

export function useOfficeQuestions() {
  return inject(key);
}
