<script lang="ts">
    import { ArrowUpRight, Plus } from '@lucide/svelte';
    import type { RepositoryState } from '../../shared/desktop';

    let { repositoryState, repositoryError, loadingRepository, newProject, chooseRepository }: {
        repositoryState: RepositoryState;
        repositoryError: string;
        loadingRepository: boolean;
        newProject: () => void;
        chooseRepository: () => void;
    } = $props();
</script>

<section class="launch-screen">
    <div class="launch-copy">
        <h1>Welcome to Huzzah</h1>
        <p>Start a new project, or open an existing folder to pick up where you left off.</p>
        <button class="launch-action" onclick={newProject} disabled={loadingRepository}><span>NEW PROJECT</span><strong><Plus size={18} strokeWidth={1.75} aria-hidden="true" /></strong></button>
        <button class="launch-action secondary" onclick={chooseRepository} disabled={loadingRepository}><span>{loadingRepository ? 'RESTORING WORKSPACE…' : 'OPEN A PROJECT'}</span><strong><ArrowUpRight size={18} strokeWidth={1.75} aria-hidden="true" /></strong></button>
        {#if repositoryState.status === 'missing'}<div class="notice"><strong>RECENT PROJECT NOT FOUND</strong><span>{repositoryState.path}</span></div>{/if}
        {#if repositoryError}<div class="notice error-notice"><strong>COULDN’T OPEN PROJECT</strong><span>{repositoryError}</span></div>{/if}
    </div>
</section>

<style>
    .launch-action.secondary { margin-top: 10px; }
</style>
