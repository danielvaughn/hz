<script lang="ts">
    import { ArrowUpRight } from '@lucide/svelte';
    import type { RepositoryState } from '../../shared/desktop';

    let { repositoryState, repositoryError, loadingRepository, chooseRepository }: {
        repositoryState: RepositoryState;
        repositoryError: string;
        loadingRepository: boolean;
        chooseRepository: () => void;
    } = $props();
</script>

<section class="launch-screen">
    <div class="launch-copy">
        <h1>Welcome to Huzzah</h1>
        <p>Open a local repository to browse and edit supported text files in a focused workspace.</p>
        <button class="launch-action" onclick={chooseRepository} disabled={loadingRepository}><span>{loadingRepository ? 'RESTORING WORKSPACE…' : 'OPEN A REPOSITORY'}</span><strong><ArrowUpRight size={18} strokeWidth={1.75} aria-hidden="true" /></strong></button>
        {#if repositoryState.status === 'missing'}<div class="notice"><strong>RECENT REPOSITORY NOT FOUND</strong><span>{repositoryState.path}</span></div>{/if}
        {#if repositoryError}<div class="notice error-notice"><strong>COULDN’T OPEN REPOSITORY</strong><span>{repositoryError}</span></div>{/if}
    </div>
</section>