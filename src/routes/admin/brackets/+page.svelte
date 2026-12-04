<script lang="ts">
  import type { ActionData, PageData } from './$types';
  import { enhance } from '$app/forms';
  import Button from '#lib/components/ui/Button.svelte';
  import Card from '#lib/components/ui/Card.svelte';
  import { toast } from '#lib/state/toast.svelte.js';
  import CircleCheck from '~icons/lucide/circle-check';

  let { data, form }: { data: PageData; form: ActionData } = $props();

  let lastFormResult: ActionData = null;
  $effect(() => {
    if (form && form !== lastFormResult) {
      lastFormResult = form;
      if (form.success && form.message) {
        toast.success(form.message);
      } else if (form.error) {
        toast.error(form.error);
      }
    }
  });

  let repairing = $state<string | null>(null);

  const kindLabel: Record<string, string> = {
    STALE_TEAM: 'Left behind',
    WRONG_TEAM: 'Wrong team',
    MISSING_TEAM: 'Not advanced',
    MISSING_MATCH: 'No match page',
  };
</script>

<div class="max-w-7xl mx-auto space-y-6">
  <div>
    <h1 class="text-3xl font-bold text-text-heading mb-2">Bracket health</h1>
    <p class="text-text-body">
      Playoff brackets whose slots do not match their results. Repair takes out teams that should
      not be there (cancelling their unplayed matches), moves on the teams a result should have
      sent, and creates missing match pages. It never touches a match that already has a result;
      those are listed for you to correct or reset first.
    </p>
    <p class="mt-2 text-sm text-warning-ink">
      Repair trusts the results as they are recorded. If a result itself is wrong, correct that
      match's score first (its page shows what that will cancel); the bracket then follows on its
      own.
    </p>
  </div>

  {#if data.divisions.length === 0}
    <Card padding="none" class="p-12 text-center">
      <div class="mb-4 flex justify-center text-success-ink">
        <CircleCheck class="size-16" />
      </div>
      <h3 class="text-xl font-bold text-text-heading mb-2">Every bracket adds up</h3>
      <p class="text-text-body">
        Checked {data.checked} playoff bracket{data.checked === 1 ? '' : 's'}.
      </p>
    </Card>
  {:else}
    {#each data.divisions as division (`${division.seasonId}:${division.divisionId}`)}
      {@const key = `${division.seasonId}:${division.divisionId}`}
      <Card padding="lg">
        <div class="flex flex-wrap items-start justify-between gap-4 mb-4">
          <div>
            <h2 class="text-lg font-bold text-text-heading">{division.division}</h2>
            <p class="text-sm text-text-label">{division.season}</p>
          </div>
          {#if division.repairable}
            <form
              method="POST"
              action="?/repair"
              use:enhance={() => {
                repairing = key;
                return async ({ update }) => {
                  await update();
                  repairing = null;
                };
              }}
            >
              <input type="hidden" name="seasonId" value={division.seasonId} />
              <input type="hidden" name="divisionId" value={division.divisionId} />
              <Button variant="primary" type="submit" disabled={repairing !== null}>
                {repairing === key ? 'Repairing...' : 'Repair'}
              </Button>
            </form>
          {/if}
        </div>

        <ul class="space-y-3">
          {#each division.issues as issue}
            <li class="rounded-lg bg-surface-input p-3 text-sm">
              <span
                class="mr-2 rounded px-2 py-0.5 text-xs font-semibold {issue.needsStaff
                  ? 'bg-danger-500/10 text-danger-ink'
                  : 'bg-warning-500/10 text-warning-ink'}"
              >
                {kindLabel[issue.kind] ?? issue.kind}
              </span>
              <span class="text-text-body">{issue.text}</span>
              {#if issue.needsStaff}
                <p class="mt-2 text-xs text-danger-ink">{issue.needsStaff}</p>
              {/if}
            </li>
          {/each}
        </ul>
      </Card>
    {/each}
  {/if}
</div>
