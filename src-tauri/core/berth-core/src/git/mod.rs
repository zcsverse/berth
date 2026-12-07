//! Git 领域：仓库探测、凭证助手、仓库操作命令与 Git / GitHub 设置。

pub mod checkpoints;
pub mod commands;
pub mod conflicts;
pub mod credential;
pub mod handoff;
pub mod repo;
pub mod stash;
pub mod version_control;

use crate::models::{GitCredentials, GitHubAccountsSettings, GitSettings};
use checkpoints as cp;
use commands as git;
use version_control as vc;

pub(crate) fn routes(table: &mut crate::router::Table) {
    crate::routes! { table;
        clone_repository(core, url: String, target_dir: String, credentials: Option<GitCredentials>) =>
            git::clone_repository(&url, &target_dir, credentials.as_ref(), &core.db, &core.data_dir);
        get_git_branch(core, path: String) => git::get_git_branch(path);
        get_git_head(core, path: String) => git::get_git_head(path);
        git_init(core, path: String) => git::git_init(path);
        git_pull(core, path: String, credentials: Option<GitCredentials>) =>
            git::git_pull(&path, credentials.as_ref(), &core.db, &core.data_dir);
        git_start_pull_merge(core, path: String, upstream_commit: Option<String>) =>
            git::git_start_pull_merge(path, upstream_commit);
        git_has_merge_head(core, path: String) => git::git_has_merge_head(path);
        git_fetch(core, path: String, credentials: Option<GitCredentials>) =>
            git::git_fetch(&path, credentials.as_ref(), &core.db, &core.data_dir);
        git_push_info(core, path: String) => git::git_push_info(path);
        git_push(core, path: String, remote: Option<String>, credentials: Option<GitCredentials>, folder_id: Option<i32>) =>
            git::git_push(&core.data_dir, &core.emitter, folder_id, &path, remote.as_deref(), credentials.as_ref(), &core.db);
        git_new_branch(core, path: String, branch_name: String, start_point: Option<String>) =>
            git::git_new_branch(path, branch_name, start_point);
        git_worktree_add(core, path: String, branch_name: String, worktree_path: String) =>
            git::git_worktree_add(path, branch_name, worktree_path);
        git_checkout(core, path: String, branch_name: String) => git::git_checkout(path, branch_name);
        git_reset(core, path: String, commit: String, mode: String) => git::git_reset(path, commit, mode);
        git_list_branches(core, path: String) => git::git_list_branches(path);
        git_stash_push(core, path: String, message: Option<String>, keep_index: bool) =>
            git::git_stash_push(path, message, keep_index);
        git_stash_pop(core, path: String, stash_ref: Option<String>) => git::git_stash_pop(path, stash_ref);
        git_stash_list(core, path: String) => git::git_stash_list(path);
        git_stash_apply(core, path: String, stash_ref: String) => git::git_stash_apply(path, stash_ref);
        git_stash_drop(core, path: String, stash_ref: String) => git::git_stash_drop(path, stash_ref);
        git_stash_clear(core, path: String) => git::git_stash_clear(path);
        git_stash_show(core, path: String, stash_ref: String) => git::git_stash_show(path, stash_ref);
        git_status(core, path: String, show_all_untracked: Option<bool>) => git::git_status(path, show_all_untracked);
        git_is_tracked(core, path: String, file: String) => git::git_is_tracked(path, file);
        git_diff(core, path: String, file: Option<String>) => git::git_diff(path, file);
        git_diff_with_branch(core, path: String, branch: String, file: Option<String>) =>
            git::git_diff_with_branch(path, branch, file);
        git_show_diff(core, path: String, commit: String, file: Option<String>) => git::git_show_diff(path, commit, file);
        git_show_file(core, path: String, file: String, ref_name: Option<String>) => git::git_show_file(path, file, ref_name);
        git_commit(core, path: String, message: String, files: Vec<String>, folder_id: Option<i32>, amend: Option<bool>) =>
            git::git_commit(&core.emitter, folder_id, &core.db.conn, &path, &message, &files, amend.unwrap_or(false));
        git_rollback_file(core, path: String, file: String) => git::git_rollback_file(path, file);
        git_add_files(core, path: String, files: Vec<String>) => git::git_add_files(path, files);
        git_list_all_branches(core, path: String) => git::git_list_all_branches(path);
        git_list_remotes(core, path: String) => git::git_list_remotes(path);
        git_fetch_remote(core, path: String, name: String, credentials: Option<GitCredentials>) =>
            git::git_fetch_remote(&path, &name, credentials.as_ref(), &core.db, &core.data_dir);
        git_add_remote(core, path: String, name: String, url: String) => git::git_add_remote(path, name, url);
        git_remove_remote(core, path: String, name: String) => git::git_remove_remote(path, name);
        git_set_remote_url(core, path: String, name: String, url: String) => git::git_set_remote_url(path, name, url);
        git_merge(core, path: String, branch_name: String) => git::git_merge(path, branch_name);
        git_rebase(core, path: String, branch_name: String) => git::git_rebase(path, branch_name);
        git_delete_branch(core, path: String, branch_name: String, force: bool) =>
            git::git_delete_branch(path, branch_name, force);
        git_delete_remote_branch(core, path: String, remote: String, branch: String, credentials: Option<GitCredentials>) =>
            git::git_delete_remote_branch(&path, &remote, &branch, credentials.as_ref(), &core.db, &core.data_dir);
        git_list_conflicts(core, path: String) => git::git_list_conflicts(path);
        git_conflict_file_versions(core, path: String, file: String) => git::git_conflict_file_versions(path, file);
        git_resolve_conflict(core, path: String, file: String, content: String) =>
            git::git_resolve_conflict(path, file, content);
        git_abort_operation(core, path: String, operation: String) => git::git_abort_operation(path, operation);
        git_continue_operation(core, path: String, operation: String) => git::git_continue_operation(path, operation);
        git_log(core, path: String, limit: Option<u32>, branch: Option<String>, remote: Option<String>, skip: Option<u32>,
                author: Option<String>, all_branches: Option<bool>, with_files: Option<bool>, include_unpushed: Option<bool>) =>
            git::git_log(path, limit, branch, remote, skip, author, all_branches, with_files, include_unpushed);
        git_commit_days(core, path: String, days: u32) => git::git_commit_days(path, days);
        git_current_user(core, path: String) => git::git_current_user(path);
        git_commit_files(core, path: String, commit: String) => git::git_commit_files(path, commit);
        git_search_authors(core, path: String, query: String, limit: Option<u32>) => git::git_search_authors(path, query, limit);
        git_commit_branches(core, path: String, commit: String) => git::git_commit_branches(path, commit);
        git_checkpoint_create(core, path: String, label: Option<String>) => cp::git_checkpoint_create(path, label);
        git_checkpoint_list(core, path: String, limit: Option<u32>) => cp::git_checkpoint_list(path, limit);
        git_checkpoint_restore(core, path: String, id: String, skip_backup: Option<bool>) =>
            cp::git_checkpoint_restore(path, id, skip_backup);
        git_checkpoint_delete(core, path: String, id: String) => cp::git_checkpoint_delete(path, id);
        git_context_handoff(core, path: String, max_diff_bytes: Option<usize>) =>
            handoff::git_context_handoff(path, max_diff_bytes);
        detect_git(core) => vc::detect_git(&core.db);
        test_git_path(core, path: String) => vc::test_git_path(path);
        get_git_settings(core) => vc::get_git_settings(&core.db);
        update_git_settings(core, settings: GitSettings) => vc::update_git_settings(settings, &core.db);
        get_github_accounts(core) => vc::get_github_accounts(&core.db);
        validate_github_token(core, server_url: String, token: String) => vc::validate_github_token(server_url, token);
        update_github_accounts(core, settings: GitHubAccountsSettings) => vc::update_github_accounts(settings, &core.db);
        save_account_token(core, account_id: String, token: String) => vc::save_account_token(account_id, token);
        get_account_token(core, account_id: String) => vc::get_account_token(account_id);
        delete_account_token(core, account_id: String) => vc::delete_account_token(account_id);
    }
}
