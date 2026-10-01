<script lang="ts">
    import { ArrowUpRight, Check } from '@lucide/svelte';
    import { INITIALIZATION_STEPS, type InitializationPlan, type InitializationStep } from '../../shared/initialization';

    let { repositoryName, plan, initializing, error, onInitialize, onOpenRepository }: {
        repositoryName: string;
        plan: InitializationPlan;
        initializing: boolean;
        error: string;
        onInitialize: () => void;
        onOpenRepository: () => void;
    } = $props();

    const STEPS: Record<InitializationStep, { title: string; detail: string }> = {
        'create-repository': {
            title: 'Create a git repository',
            detail: 'This folder isn’t under version control yet. Runs git init here.'
        },
        'create-spec-directory': {
            title: 'Create the hz/ directory',
            detail: 'Your specification files live here.'
        },
        'write-config': {
            title: 'Write .huzzah/config.json',
            detail: 'Tells Huzzah where to find your specifications.'
        },
        'commit-config': {
            title: 'Create the first commit',
            detail: 'Commits only .huzzah/config.json, so synchronization has a starting point. Your other files stay uncommitted.'
        }
    };

    let remaining = $derived<readonly InitializationStep[]>(plan.status === 'required' ? plan.steps : []);
</script>

<section class="launch-screen">
    <div class="launch-copy">
        {#if plan.status === 'blocked'}
            <h1>Can’t initialize {repositoryName}</h1>
            {#if plan.reason === 'wrong-root'}
                <p>This folder is inside a larger git repository. Open the repository’s root folder instead.</p>
                <div class="notice"><strong>REPOSITORY ROOT</strong><span>{plan.repositoryRoot}</span></div>
            {:else if plan.reason === 'git-unavailable'}
                <p>Huzzah couldn’t run git. Install git, then reopen this repository.</p>
            {:else}
                <p>The existing .huzzah/config.json needs to be fixed before this repository can be used.</p>
                <div class="notice error-notice"><strong>INVALID CONFIGURATION</strong><span>{plan.message}</span></div>
            {/if}
            <button class="launch-action" onclick={onOpenRepository}><span>OPEN ANOTHER REPOSITORY</span><strong><ArrowUpRight size={18} strokeWidth={1.75} aria-hidden="true" /></strong></button>
        {:else}
            <h1>Initialize {repositoryName}</h1>
            <p>This repository isn’t ready for Huzzah yet. Initializing will complete the remaining steps:</p>
            <ol class="steps">
                {#each INITIALIZATION_STEPS as step, index (step)}
                    {#if remaining.includes(step)}
                        <li><b>{index + 1}</b><div><strong>{STEPS[step].title}</strong><span>{STEPS[step].detail}</span></div></li>
                    {:else}
                        <li class="done"><b>{index + 1}</b><div><strong><s>{STEPS[step].title}</s></strong><span>Already done</span></div><Check class="step-check" size={15} strokeWidth={2} aria-hidden="true" /></li>
                    {/if}
                {/each}
            </ol>
            <button class="launch-action" onclick={onInitialize} disabled={initializing || remaining.length === 0}><span>{initializing ? 'INITIALIZING…' : 'INITIALIZE REPOSITORY'}</span><strong><ArrowUpRight size={18} strokeWidth={1.75} aria-hidden="true" /></strong></button>
            {#if error}<div class="notice error-notice"><strong>COULDN’T INITIALIZE REPOSITORY</strong><span>{error}</span></div>{/if}
        {/if}
    </div>
</section>

<style>
    .launch-copy { justify-self: center; }
    .steps { display: grid; gap: 14px; max-width: 470px; margin: 24px 0 0; padding: 0; list-style: none; }
    .steps li { display: grid; grid-template-columns: 22px minmax(0, 1fr) 15px; gap: 12px; align-items: start; }
    .steps b { display: grid; place-items: center; width: 22px; height: 22px; border: 1px solid #524528; color: #e2bd7a; font: 700 9px/1 var(--font-mono); }
    .steps strong { display: block; color: var(--text); font: 600 12px/1.4 var(--font-mono); }
    .steps span { display: block; margin-top: 4px; color: var(--text-muted); font: 10px/1.55 var(--font-mono); }
    .steps .done b { border-color: var(--line); color: var(--text-muted); }
    .steps .done strong { color: var(--text-muted); font-weight: 400; }
    .steps :global(.step-check) { margin-top: 4px; color: #e2bd7a; }
    .notice span { overflow: visible; white-space: normal; overflow-wrap: anywhere; }
</style>
