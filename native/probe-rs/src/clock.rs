use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub trait Clock {
    fn now_ms(&self) -> f64;
    fn wall_ms(&self) -> f64;
    fn sleep(&self, duration: Duration);
}

#[cfg(windows)]
mod win_timer {
    use std::ffi::c_void;
    use std::time::Duration;

    const CREATE_WAITABLE_TIMER_HIGH_RESOLUTION: u32 = 0x0000_0002;
    const TIMER_ALL_ACCESS: u32 = 0x001F_0003;
    const INFINITE: u32 = 0xFFFF_FFFF;

    #[link(name = "winmm")]
    unsafe extern "system" {
        fn timeBeginPeriod(u_period: u32) -> u32;
        fn timeEndPeriod(u_period: u32) -> u32;
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateWaitableTimerExW(
            attributes: *mut c_void,
            name: *const u16,
            flags: u32,
            access: u32,
        ) -> *mut c_void;
        fn SetWaitableTimer(
            timer: *mut c_void,
            due_time: *const i64,
            period: i32,
            completion: *mut c_void,
            arg: *mut c_void,
            resume: i32,
        ) -> i32;
        fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    pub struct ResolutionGuard {
        active: bool,
    }

    impl ResolutionGuard {
        pub fn acquire() -> Self {
            // Process-local on Windows 10 2004+ / Windows 11; ensures WaitOnAddress/recv_timeout uses 1 ms ticks.
            let active = unsafe { timeBeginPeriod(1) == 0 };
            Self { active }
        }
    }

    impl Drop for ResolutionGuard {
        fn drop(&mut self) {
            if self.active {
                unsafe {
                    timeEndPeriod(1);
                }
            }
        }
    }

    pub struct HighResTimer {
        handle: *mut c_void,
    }

    impl HighResTimer {
        pub fn new() -> Option<Self> {
            let handle = unsafe {
                CreateWaitableTimerExW(
                    std::ptr::null_mut(),
                    std::ptr::null(),
                    CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                    TIMER_ALL_ACCESS,
                )
            };
            if handle.is_null() {
                None
            } else {
                Some(Self { handle })
            }
        }

        pub fn sleep(&self, duration: Duration) -> bool {
            if duration.is_zero() {
                return true;
            }
            let ticks = (duration.as_nanos() / 100).max(1).min(i64::MAX as u128) as i64;
            let due_time = -ticks;
            let ok = unsafe {
                SetWaitableTimer(
                    self.handle,
                    &due_time,
                    0,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    0,
                )
            };
            if ok == 0 {
                return false;
            }
            unsafe { WaitForSingleObject(self.handle, INFINITE) == 0 }
        }
    }

    impl Drop for HighResTimer {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.handle);
            }
        }
    }
}

pub struct TimerResolutionGuard {
    #[cfg(windows)]
    _inner: win_timer::ResolutionGuard,
}

impl TimerResolutionGuard {
    pub fn acquire() -> Self {
        Self {
            #[cfg(windows)]
            _inner: win_timer::ResolutionGuard::acquire(),
        }
    }
}

pub struct SystemClock {
    start: Instant,
    #[cfg(windows)]
    timer: Option<win_timer::HighResTimer>,
}
impl SystemClock {
    pub fn new() -> Self {
        Self {
            start: Instant::now(),
            #[cfg(windows)]
            timer: win_timer::HighResTimer::new(),
        }
    }
}
impl Clock for SystemClock {
    fn now_ms(&self) -> f64 {
        self.start.elapsed().as_secs_f64() * 1000.0
    }
    fn wall_ms(&self) -> f64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("System clock")
            .as_secs_f64()
            * 1000.0
    }
    fn sleep(&self, duration: Duration) {
        #[cfg(windows)]
        if let Some(timer) = &self.timer
            && timer.sleep(duration)
        {
            return;
        }
        std::thread::sleep(duration);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sleep_reaches_requested_duration() {
        let clock = SystemClock::new();
        let duration = Duration::from_millis(5);
        let start = Instant::now();
        clock.sleep(duration);
        assert!(start.elapsed() >= duration);
    }

    #[cfg(windows)]
    #[test]
    fn windows_high_resolution_timer_avoids_coarse_tick_delays() {
        let _guard = TimerResolutionGuard::acquire();
        let clock = SystemClock::new();
        let start = Instant::now();
        for _ in 0..20 {
            clock.sleep(Duration::from_millis(5));
        }
        let elapsed_ms = start.elapsed().as_secs_f64() * 1000.0;
        // Without a high-resolution timer on Windows, 20 x 5ms sleeps take ~312ms (15.6ms grid).
        assert!(
            elapsed_ms < 180.0,
            "20 x 5ms high-res sleeps took {elapsed_ms:.1}ms"
        );
    }
}
