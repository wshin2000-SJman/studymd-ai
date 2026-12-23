//! 화면을 막지 않는 요청: 작업 스레드에서 돌리고, 끝나면 채널로 결과를 넘기고 화면을 다시 그리게 한다.

use std::sync::mpsc::{self, Receiver, TryRecvError};

use eframe::egui;

/// 아직 안 끝난 작업. 화면이 매 프레임 `poll`로 들여다본다.
pub struct Pending<T> {
    rx: Option<Receiver<T>>,
}

/// `f`를 새 스레드에서 돌린다. 끝나면 결과를 넘기고 화면을 다시 그리게 한다.
/// `Pending`을 버려도(창 닫힘 등) 작업 스레드는 결과를 조용히 버린다.
pub fn spawn_job<T: Send + 'static>(
    ctx: &egui::Context,
    f: impl FnOnce() -> T + Send + 'static,
) -> Pending<T> {
    let (tx, rx) = mpsc::channel();
    let ctx = ctx.clone();
    std::thread::spawn(move || {
        let out = f();
        // 받는 쪽이 사라졌으면(창 닫힘) 그냥 버린다.
        if tx.send(out).is_ok() {
            ctx.request_repaint();
        }
    });
    Pending { rx: Some(rx) }
}

impl<T> Pending<T> {
    /// 결과가 왔으면 한 번만 `Some`. 그 뒤로는 늘 `None`.
    pub fn poll(&mut self) -> Option<T> {
        let rx = self.rx.as_ref()?;
        match rx.try_recv() {
            Ok(v) => {
                self.rx = None;
                Some(v)
            }
            Err(TryRecvError::Empty) => None,
            Err(TryRecvError::Disconnected) => {
                self.rx = None;
                None
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use eframe::egui;

    #[test]
    fn pending_delivers_once() {
        let ctx = egui::Context::default();
        let mut p = spawn_job(&ctx, || 7);
        let got = (0..200).find_map(|_| {
            std::thread::sleep(std::time::Duration::from_millis(5));
            p.poll()
        });
        assert_eq!(got, Some(7));
        assert_eq!(p.poll(), None);
    }

    #[test]
    fn dropped_pending_does_not_panic() {
        let ctx = egui::Context::default();
        let p = spawn_job(&ctx, || {
            std::thread::sleep(std::time::Duration::from_millis(50));
            1
        });
        drop(p);
        std::thread::sleep(std::time::Duration::from_millis(100)); // 작업 스레드가 보내기에 실패해도 패닉 없음
    }
}
