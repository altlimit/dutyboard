<script setup>
import { computed, ref } from "vue";
import { api } from "../lib/altengine.js";
import { user } from "../lib/session.js";
import { toastError, toastOk } from "../lib/toast.js";
const props = defineProps({ activity: Object, projectId: String, ownerUid: String });
const busy = ref(false);
const allowed = computed(() => props.activity?.state === "limited" && props.activity.machineId && user.value &&
  (user.value.uid === props.ownerUid || user.value.uid === props.activity.machineOwnerUid));
async function retry() {
  busy.value = true;
  // The result goes to the toast: once the retry works this button is gone, and a message beside it
  // would go with it.
  try {
    const res = await api("/machines/retry", { machine_id: props.activity.machineId, project_id: props.projectId, reset_limits: true });
    toastOk(res.online === false ? "Retry saved — it will run when the machine reconnects." : "Retry requested. The machine will recheck its agents and try again.");
  } catch (err) { toastError(err); }
  finally { busy.value = false; }
}
</script>

<template>
  <div v-if="allowed" class="small" style="margin-top: 0.5rem">
    <button type="button" class="link small" :disabled="busy" title="After fixing sign-in or usage on the server, clear this board's model cooldowns and retry its held work." @click="retry">
      {{ busy ? "Requesting retry…" : "Retry now" }}
    </button>
  </div>
</template>
