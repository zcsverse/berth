use sea_orm_migration::prelude::*;

mod m20260211_000001_init;
mod m20260219_000001_folder_command;
mod m20260221_000001_folder_is_open;
mod m20260226_000001_agent_setting;
mod m20260227_000001_folder_parent_branch;
mod m20260330_000001_chat_channel;
mod m20260401_000001_chat_channel_sender_context;
mod m20260404_000001_model_provider;
mod m20260406_000001_agent_setting_model_provider;
mod m20260420_000001_opened_tabs;
mod m20260422_000001_folder_sort_order;
mod m20260423_000001_drop_folder_parent_branch;
mod m20260424_000001_folder_color;
mod m20260424_000002_quick_message;
mod m20260513_000001_remote_workspace_connection;
mod m20260518_000001_model_provider_single_type_and_model;
mod m20260522_000001_delegation_columns;
mod m20260607_000001_folder_parent_id;
mod m20260608_000001_conversation_title_locked;
mod m20260610_000001_conversation_pinned_at;
mod m20260611_000001_folder_is_chat;
mod m20260612_000001_conversation_folder_kind;
mod m20260621_000001_automation;
mod m20260630_000001_conversation_parent_id_index;
mod m20260703_000001_chat_channel_thread_binding;
mod m20260717_000001_folder_alias;
mod m20260720_000001_primary_tabs;
mod m20260728_000001_folder_bound_resources;
mod m20260729_000001_conversation_expert_binding;
mod m20260811_000001_delegation_outcome;
mod m20260811_000002_drop_conversation_status;
mod m20260820_000001_project_agent_session_index;
mod m20260820_000002_folder_pinned_at;
mod m20260830_000001_automation_terminal;
mod m20260906_000001_agent_setting_model_key;
mod m20260906_000002_model_provider_website;
mod m20260907_000001_model_provider_kind;
mod m20260908_000001_automation_run_review;
mod m20260918_000001_model_provider_overlay;
mod m20260926_000001_folder_project_runtime_id;
mod m20260930_000001_folder_retire_closed;
mod m20261027_000001_model_provider_endpoints;
mod m20261027_000002_device;
mod m20261027_000003_device_project;
mod m20261101_000001_drop_device_project;
mod m20261120_000001_project;
mod m20261120_000002_space_dirs;
mod m20261121_000001_drop_project_reference;
mod m20261204_000001_provider_token_usage;
mod m20261204_000002_provider_tool_usage;
mod m20261204_000003_provider_telemetry_events;
mod m20261207_000001_remote_sessions;
mod m20261207_000002_provider_subscription;
mod m20261226_000001_hub_cache_columns;
mod m20261226_000002_subscription_hub_revision;
pub struct Migrator;

#[async_trait::async_trait]
impl MigratorTrait for Migrator {
    fn migrations() -> Vec<Box<dyn MigrationTrait>> {
        vec![
            Box::new(m20260211_000001_init::Migration),
            Box::new(m20260219_000001_folder_command::Migration),
            Box::new(m20260221_000001_folder_is_open::Migration),
            Box::new(m20260226_000001_agent_setting::Migration),
            Box::new(m20260227_000001_folder_parent_branch::Migration),
            Box::new(m20260330_000001_chat_channel::Migration),
            Box::new(m20260401_000001_chat_channel_sender_context::Migration),
            Box::new(m20260404_000001_model_provider::Migration),
            Box::new(m20260406_000001_agent_setting_model_provider::Migration),
            Box::new(m20260420_000001_opened_tabs::Migration),
            Box::new(m20260422_000001_folder_sort_order::Migration),
            Box::new(m20260423_000001_drop_folder_parent_branch::Migration),
            Box::new(m20260424_000001_folder_color::Migration),
            Box::new(m20260424_000002_quick_message::Migration),
            Box::new(m20260513_000001_remote_workspace_connection::Migration),
            Box::new(m20260518_000001_model_provider_single_type_and_model::Migration),
            Box::new(m20260522_000001_delegation_columns::Migration),
            Box::new(m20260607_000001_folder_parent_id::Migration),
            Box::new(m20260608_000001_conversation_title_locked::Migration),
            Box::new(m20260610_000001_conversation_pinned_at::Migration),
            Box::new(m20260611_000001_folder_is_chat::Migration),
            Box::new(m20260612_000001_conversation_folder_kind::Migration),
            Box::new(m20260621_000001_automation::Migration),
            Box::new(m20260630_000001_conversation_parent_id_index::Migration),
            Box::new(m20260703_000001_chat_channel_thread_binding::Migration),
            Box::new(m20260717_000001_folder_alias::Migration),
            Box::new(m20260720_000001_primary_tabs::Migration),
            Box::new(m20260728_000001_folder_bound_resources::Migration),
            Box::new(m20260729_000001_conversation_expert_binding::Migration),
            Box::new(m20260811_000001_delegation_outcome::Migration),
            Box::new(m20260811_000002_drop_conversation_status::Migration),
            Box::new(m20260820_000001_project_agent_session_index::Migration),
            Box::new(m20260820_000002_folder_pinned_at::Migration),
            Box::new(m20260830_000001_automation_terminal::Migration),
            Box::new(m20260906_000001_agent_setting_model_key::Migration),
            Box::new(m20260906_000002_model_provider_website::Migration),
            Box::new(m20260907_000001_model_provider_kind::Migration),
            Box::new(m20260908_000001_automation_run_review::Migration),
            Box::new(m20260918_000001_model_provider_overlay::Migration),
            Box::new(m20260926_000001_folder_project_runtime_id::Migration),
            Box::new(m20260930_000001_folder_retire_closed::Migration),
            Box::new(m20261027_000001_model_provider_endpoints::Migration),
            Box::new(m20261027_000002_device::Migration),
            Box::new(m20261027_000003_device_project::Migration),
            Box::new(m20261101_000001_drop_device_project::Migration),
            Box::new(m20261120_000001_project::Migration),
            Box::new(m20261120_000002_space_dirs::Migration),
            Box::new(m20261121_000001_drop_project_reference::Migration),
            Box::new(m20261204_000001_provider_token_usage::Migration),
            Box::new(m20261204_000002_provider_tool_usage::Migration),
            Box::new(m20261204_000003_provider_telemetry_events::Migration),
            Box::new(m20261207_000001_remote_sessions::Migration),
            Box::new(m20261207_000002_provider_subscription::Migration),
            Box::new(m20261226_000001_hub_cache_columns::Migration),
            Box::new(m20261226_000002_subscription_hub_revision::Migration),
        ]
    }
}
