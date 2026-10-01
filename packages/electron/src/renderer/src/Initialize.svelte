<script lang="ts">
    import { ArrowUpRight } from '@lucide/svelte';

    let { repositoryName, initializing, error, onInitialize }: {
        repositoryName: string;
        initializing: boolean;
        error: string;
        onInitialize: () => void;
    } = $props();
</script>

<section class="launch-screen">
    <div class="launch-copy">
        <h1>Initialize {repositoryName}</h1>
        <p>This repository isn’t set up for Huzzah yet. Initializing creates an <code>hz/</code> directory for specifications and a <code>.huzzah/config.json</code> file.</p>
        <button class="launch-action" onclick={onInitialize} disabled={initializing}><span>{initializing ? 'INITIALIZING…' : 'INITIALIZE REPOSITORY'}</span><strong><ArrowUpRight size={18} strokeWidth={1.75} aria-hidden="true" /></strong></button>
        {#if error}<div class="notice error-notice"><strong>COULDN’T INITIALIZE REPOSITORY</strong><span>{error}</span></div>{/if}
    </div>
</section>

<style>
    .launch-copy { justify-self: center; }
    code { color: var(--text); }
</style>
