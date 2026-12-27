<script lang="ts">
  import type { PageData } from './$types';
  import Badge from '#lib/components/ui/Badge.svelte';
  import Card from '#lib/components/ui/Card.svelte';
  import CircleCheck from '~icons/lucide/circle-check';

  let { data }: { data: PageData } = $props();

  type Filter = 'all' | 'overdue' | 'soon' | 'none';
  let filter = $state<Filter>('all');

  const counts = $derived({
    all: data.rows.length,
    overdue: data.rows.filter((row) => row.state === 'overdue').length,
    soon: data.rows.filter((row) => row.state === 'soon').length,
    none: data.rows.filter((row) => row.state === 'none').length,
  });

  const shown = $derived(
    filter === 'all' ? data.rows : data.rows.filter((row) => row.state === filter),
  );

  const filters: Array<{ value: Filter; label: string }> = [
    { value: 'all', label: 'All' },
    { value: 'overdue', label: 'Overdue' },
    { value: 'soon', label: 'Under 2 days' },
    { value: 'none', label: 'No deadline' },
  ];

  const stateColor = {
    overdue: 'red',
    soon: 'yellow',
    open: 'blue',
    none: 'zinc',
  } as const;

  function formatUtc(iso: string | null): string {
    if (!iso) return '—';
    return (
      new Date(iso).toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'UTC',
        hour12: true,
      }) + ' UTC'
    );
  }

  function age(iso: string | null): string | null {
    if (!iso) return null;
    const days = (new Date(data.loadedAt).getTime() - new Date(iso).getTime()) / 86_400_000;
    if (days < 1) return 'today';
    const whole = Math.floor(days);
    return `${whole} day${whole === 1 ? '' : 's'} ago`;
  }
</script>

<div class="max-w-7xl mx-auto space-y-6">
  <div>
    <h1 class="text-3xl font-bold text-text-heading mb-2">Playoff deadlines</h1>
    <p class="text-text-body">
      Every unplayed bracket match and how long it has left. Playoff matches have five days from
      when they are created (rulebook 6.6.1). Teams get Discord reminders two days and one day
      before the deadline unless they have agreed a time inside it, and the staff channel is told
      when a match goes overdue. Open a match to extend its deadline.
    </p>
  </div>

  <div class="flex flex-wrap gap-2">
    {#each filters as option}
      <button
        type="button"
        class="rounded-lg border px-3 py-1.5 text-sm transition-colors {filter === option.value
          ? 'border-primary-500 bg-primary-500/15 text-text-heading'
          : 'border-border-input bg-surface-input text-text-body hover:bg-surface-hover'}"
        onclick={() => (filter = option.value)}
      >
        {option.label}
        <span class="ml-1 text-text-muted">{counts[option.value]}</span>
      </button>
    {/each}
  </div>

  {#if shown.length === 0}
    <Card padding="none" class="p-12 text-center">
      <div class="mb-4 flex justify-center text-success-ink">
        <CircleCheck class="size-16" />
      </div>
      <h3 class="text-xl font-bold text-text-heading mb-2">Nothing here</h3>
      <p class="text-text-body">
        {filter === 'all'
          ? 'There are no unplayed playoff matches.'
          : 'No unplayed playoff matches match this filter.'}
      </p>
    </Card>
  {:else}
    <Card padding="none" class="overflow-x-auto">
      <table class="w-full text-sm" data-testid="deadline-table">
        <thead>
          <tr class="border-b border-border-default text-left text-xs uppercase text-text-muted">
            <th class="px-4 py-3 font-medium">Match</th>
            <th class="px-4 py-3 font-medium">Division</th>
            <th class="px-4 py-3 font-medium">Created</th>
            <th class="px-4 py-3 font-medium">Play by</th>
            <th class="px-4 py-3 font-medium">Scheduled</th>
            <th class="px-4 py-3 font-medium">Status</th>
          </tr>
        </thead>
        <tbody>
          {#each shown as row (row.matchId)}
            <tr class="border-b border-border-default/60 align-top hover:bg-surface-hover/40">
              <td class="px-4 py-3">
                <a
                  href="/matches/{row.matchId}"
                  class="font-semibold text-text-heading hover:text-primary-ink"
                >
                  {row.home.name} vs {row.away.name}
                </a>
                <p class="text-xs text-text-muted">
                  #{row.matchId}{row.round ? ` · ${row.round}` : ''}
                </p>
              </td>
              <td class="px-4 py-3">
                <p class="text-text-heading">{row.division}</p>
                <p class="text-xs text-text-muted">{row.season}</p>
              </td>
              <td class="px-4 py-3 whitespace-nowrap">
                <p class="text-text-body">{formatUtc(row.createdAt)}</p>
                {#if age(row.createdAt)}
                  <p class="text-xs text-text-muted">{age(row.createdAt)}</p>
                {/if}
              </td>
              <td class="px-4 py-3 whitespace-nowrap text-text-body">{formatUtc(row.playBy)}</td>
              <td class="px-4 py-3 whitespace-nowrap">
                <p class={row.scheduledAfterDeadline ? 'text-warning-ink' : 'text-text-body'}>
                  {row.matchDateTime ? formatUtc(row.matchDateTime) : 'Not agreed'}
                </p>
                {#if row.scheduledAfterDeadline}
                  <p class="text-xs text-warning-ink">After the deadline</p>
                {/if}
              </td>
              <td class="px-4 py-3">
                <div class="flex flex-wrap gap-1">
                  <Badge color={stateColor[row.state]}>{row.label}</Badge>
                  {#if row.scorePending}
                    <Badge color="green">Score reported</Badge>
                  {/if}
                </div>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </Card>
  {/if}
</div>
