//! Git 领域：仓库探测、凭证助手、仓库操作命令与 Git / GitHub 设置。

pub mod checkpoints;
pub mod commands;
pub mod credential;
pub mod repo;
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
        git_new_branch(core, path: String, branch_name: String, start_point: Option<String>) =>
            git::git_new_branch(path, branch_name, start_point);
        git_checkout(core, path: String, branch_name: String) => git::git_checkout(path, branch_name);
        git_reset(core, path: String, commit: String, mode: String) => git::git_reset(path, commit, mode);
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
        git_log(core, path: String, limit: Option<u32>, branch: Option<String>, remote: Option<String>, skip: Option<u32>,
                author: Option<String>, all_branches: Option<bool>, with_files: Option<bool>) =>
            git::git_log(path, limit, branch, remote, skip, author, all_branches, with_files);
        git_current_user(core, path: String) => git::git_current_user(path);
        git_search_authors(core, path: String, query: String, limit: Option<u32>) => git::git_search_authors(path, query, limit);
        git_checkpoint_create(core, path: String, label: Option<String>) => cp::git_checkpoint_create(path, label);
        git_checkpoint_list(core, path: String, limit: Option<u32>) => cp::git_checkpoint_list(path, limit);
        git_checkpoint_restore(core, path: String, id: String, skip_backup: Option<bool>) =>
            cp::git_checkpoint_restore(path, id, skip_backup);
        git_checkpoint_delete(core, path: String, id: String) => cp::git_checkpoint_delete(path, id);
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
