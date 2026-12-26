use crate::handles::session::unexpected_response;
use crate::{Pane, PaneCloseOutcome, Result, TerminalError};
use berth_term_proto::{
    KillPaneRequest, PaneKillRequest, Request, Response, CAPABILITY_SDK_PANE_BY_ID,
};

use super::target::is_already_closed_pane_error;

pub(super) async fn close_pane(pane: Pane) -> Result<PaneCloseOutcome> {
    let target = pane.target.clone();
    let stable_id = pane.stable_id;
    let response = if pane.stable_id.is_some() {
        crate::capabilities::require(&pane.transport, &[CAPABILITY_SDK_PANE_BY_ID]).await?;
        pane.transport
            .request(Request::PaneKill(PaneKillRequest {
                target: pane.proto_target_ref(),
                kill_all_except: false,
            }))
            .await
    } else {
        pane.transport
            .request(Request::KillPane(KillPaneRequest {
                target: (&target).into(),
                kill_all_except: false,
            }))
            .await
    };

    match response {
        Ok(Response::KillPane(response)) => Ok(PaneCloseOutcome::Closed {
            target: response.target.into(),
            window_destroyed: response.window_destroyed,
        }),
        Ok(response) => Err(unexpected_response("kill-pane", response)),
        Err(error) if is_already_closed_pane_error(&error, &target) => {
            Ok(PaneCloseOutcome::AlreadyClosed { target })
        }
        Err(TerminalError::PaneNotFound {
            session_name,
            pane_id,
        }) if stable_id == Some(pane_id) && session_name == target.session_name => {
            Ok(PaneCloseOutcome::AlreadyClosed { target })
        }
        Err(error) => Err(error),
    }
}
