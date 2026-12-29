# Horco-S3 Hardware Adaptation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development
> (recommended) or superpowers:executing-plans to implement this plan task-by-task.
> Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the Horco DAP_HS ESP32-S3 board use the recovered physical pinout and a
split output/input/direction SWDIO path without regressing other ESP32-S2/S3 boards.

**Architecture:** Keep board-specific numeric data in `config.hpp`, expose one stable
SWD pin contract through `SwdEngine`, and let a small BSP adapter choose direct
bidirectional SWDIO or buffered split-pin SWDIO. Host tests compile the board contract
without ESP-IDF; firmware compilation verifies IDF adapters.

**Tech Stack:** C++20, ESP-IDF dedicated GPIO, existing host CMake test harness, existing
XRDAP-Core unit tests.

---

### Task 1: Lock the recovered Horco-S3 pin contract

**Files:**
- Create: `XRDAP-ESP/firmware/tests/test_horco_board.cpp`
- Modify: `XRDAP-ESP/firmware/tests/CMakeLists.txt`
- Modify: `XRDAP-ESP/firmware/esp32sx/main/config.hpp`

- [x] **Step 1: Write the failing board contract test**

```cpp
#include "config.hpp"
#include "test.hpp"

TEST(horco_s3_pin_contract)
{
  using namespace XrDap::Config;
  CHECK(kSwclkGpio == 37);
  CHECK(kSwdioGpio == 47);
  CHECK(kSwdioInputGpio == 35);
  CHECK(kSwdioDirectionGpio == 36);
  CHECK(kNresetGpio == 40);
  CHECK(kTdiGpio == 39);
  CHECK(kTdoGpio == 38);
  CHECK(kTargetUartPort == 1);
  CHECK(kTargetUartTxGpio == 42);
  CHECK(kTargetUartRxGpio == 41);
  CHECK(kStatusLedGpio == 48);
  CHECK(kPairButtonGpio == 21);
  CHECK(kWifiButtonGpio == 21);
  CHECK(!kSerialLink);
  CHECK(kRadioMultiPeer);
}
```

- [x] **Step 2: Run the new target and verify it fails**

Run:

```powershell
cmake -S firmware/tests -B build-tests
cmake --build build-tests --target xrdap_horco_board_tests
```

Expected: compilation fails because the split SWDIO constants do not exist yet.

- [x] **Step 3: Add the complete Horco-S3 configuration**

Add board-default split-pin constants near the common configuration:

```cpp
constexpr int kSwdioInputGpio = -1;
constexpr int kSwdioDirectionGpio = -1;
```

In the `CONFIG_XRDAP_BOARD_HORCO_S3` branch set:

```cpp
constexpr int kSwclkGpio = 37;
constexpr int kSwdioGpio = 47;
constexpr int kSwdioInputGpio = 35;
constexpr int kSwdioDirectionGpio = 36;
constexpr int kNresetGpio = 40;
constexpr bool kJtagEnabled = false;
constexpr int kTdiGpio = 39;
constexpr int kTdoGpio = 38;
constexpr bool kTargetUartEnabled = true;
constexpr int kTargetUartPort = 1;
constexpr int kTargetUartTxGpio = 42;
constexpr int kTargetUartRxGpio = 41;
constexpr bool kSerialLink = false;
constexpr int kStatusLedGpio = 48;
constexpr uint32_t kStatusLedCount = 1U;
constexpr uint32_t kStatusLedPeak = 96U;
constexpr int kWifiButtonGpio = 21;
constexpr int kPairButtonGpio = 21;
constexpr bool kRadioMultiPeer = true;
```

Set `kSwdioInputGpio = -1` and `kSwdioDirectionGpio = -1` in every other board branch.

- [x] **Step 4: Register and run the host board-contract test**

Create an isolated executable with these compile definitions:

```cmake
add_executable(xrdap_horco_board_tests
    main.cpp
    test_horco_board.cpp
)
target_compile_definitions(xrdap_horco_board_tests PRIVATE
    CONFIG_IDF_TARGET_ESP32S3=1
    CONFIG_XRDAP_BOARD_HORCO_S3=1
    CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ=240
)
target_include_directories(xrdap_horco_board_tests PRIVATE
    ${CMAKE_CURRENT_LIST_DIR}
    ${CMAKE_CURRENT_LIST_DIR}/../esp32sx/main
    ${COMMON}/probe
    ${CMAKE_CURRENT_LIST_DIR}/freertos
    ${CORE}
)
```

Run:

```powershell
cmake --build build-tests --target xrdap_horco_board_tests
.\build-tests\xrdap_horco_board_tests.exe
```

Expected: one case, zero failures.

### Task 2: Add a split SWDIO hardware abstraction

**Files:**
- Create: `XRDAP-ESP/firmware/common/swd/swd_io_contract.hpp`
- Create: `XRDAP-ESP/firmware/common/swd/dedic_gpio_input.hpp`
- Modify: `XRDAP-ESP/firmware/esp32sx/main/swd_engine.hpp`
- Modify: `XRDAP-ESP/firmware/esp32sx/main/swd_fast.cpp`

- [x] **Step 1: Add failing pure tests for the SWD electrical transitions**

Create `swd_io_contract.hpp`:

```cpp
#pragma once

#include <cstdint>

namespace XrDap
{
struct SwdIoSemantics
{
  static constexpr uint32_t DriveIdle(uint32_t data_mask) { return data_mask; }

  static constexpr uint32_t ReleaseIdle(uint32_t data_mask, uint32_t direction_mask)
  {
    return data_mask | direction_mask;
  }
};
}  // namespace XrDap
```

Create `test_swd_io_contract.cpp`:

```cpp
#include "swd_io_contract.hpp"
#include "test.hpp"

TEST(swd_split_io_direction_levels)
{
  using XrDap::SwdIoSemantics;
  constexpr uint32_t data = 0x02U;
  constexpr uint32_t direction = 0x04U;
  CHECK(SwdIoSemantics::DriveIdle(data) == 0x02U);
  CHECK(SwdIoSemantics::ReleaseIdle(data, direction) == 0x06U);
}
```

- [x] **Step 2: Add `DedicGpioInput`**

Create a dedicated-GPIO input-only adapter with an `InMask()` accessor. It must not
enable an output driver or modify GPIO direction beyond input mode.

```cpp
class DedicGpioInput
{
 public:
  explicit DedicGpioInput(int gpio_num, bool pull_up = false)
  {
    gpio_reset_pin(static_cast<gpio_num_t>(gpio_num));
    gpio_set_direction(static_cast<gpio_num_t>(gpio_num), GPIO_MODE_INPUT);
    gpio_set_pull_mode(static_cast<gpio_num_t>(gpio_num),
                       pull_up ? GPIO_PULLUP_ONLY : GPIO_FLOATING);

    int gpios[1] = {gpio_num};
    dedic_gpio_bundle_config_t cfg = {};
    cfg.gpio_array = gpios;
    cfg.array_size = 1;
    cfg.flags.in_en = 1;
    ESP_ERROR_CHECK(dedic_gpio_new_bundle(&cfg, &bundle_));
    ESP_ERROR_CHECK(dedic_gpio_get_in_mask(bundle_, &in_mask_));
  }

  uint32_t InMask() const { return in_mask_; }

 private:
  dedic_gpio_bundle_handle_t bundle_ = nullptr;
  uint32_t in_mask_ = 0U;
};
```

- [x] **Step 3: Generalize `SwdFastPins`**

Represent both board variants with caller-owned masks and an explicit direction mode:

```cpp
struct SwdFastPins
{
  uint32_t cm;
  uint32_t dm;
  uint32_t im;
  DedicGpioPin* direct_swdio;
  uint32_t release_idle;
  uint32_t idle_after_ap_write;
};
```

For direct bidirectional SWDIO, `direct_swdio` is non-null and toggles the single pin
output enable. For Horco, `direct_swdio` is null, `dm` is the GPIO47 output bit, `im`
is the GPIO35 input bit, and `release_idle` includes the GPIO36 direction mask.

- [x] **Step 4: Update paced and assembly paths**

Paced and fast reads must:

1. Drive SWDIO through GPIO47 with GPIO36 low for host writes.
2. Write GPIO36 high before turnaround and input sampling.
3. Sample GPIO35 using `pins.im`.
4. Return GPIO36 low before driving the next host bit.
5. Preserve the existing SWCLK timing, AP-write idle clocks and IRAM levels.

Use these shared helpers in both paced and assembly paths:

```cpp
inline __attribute__((always_inline)) void Drive(const SwdFastPins& pins)
{
  Out(pins.dm);
  if (pins.direct_swdio != nullptr)
  {
    pins.direct_swdio->SetOutputEnable(true);
  }
}

inline __attribute__((always_inline)) void Release(const SwdFastPins& pins)
{
  if (pins.direct_swdio != nullptr)
  {
    pins.direct_swdio->SetOutputEnable(false);
  }
  Out(pins.release_idle);
}
```

- [ ] **Step 5: Run existing SWD simulation tests**

Run:

```powershell
cmake -S third_party/libxr -B build-libxr
cmake --build build-libxr
ctest --test-dir build-libxr -R swd --output-on-failure
```

Expected: all SWD protocol and target simulation cases pass.

### Task 3: Wire the Horco-S3 BSP

**Files:**
- Modify: `XRDAP-ESP/firmware/esp32sx/main/main.cpp`
- Modify: `XRDAP-ESP/firmware/esp32sx/main/jtag_service.cpp`
- Modify: `XRDAP-ESP/firmware/esp32sx/main/CMakeLists.txt`

- [x] **Step 1: Construct split pins on the SWD core**

For `CONFIG_XRDAP_BOARD_HORCO_S3`, construct:

- SWCLK dedicated output on GPIO37.
- SWDIO dedicated output on GPIO47.
- SWDIO dedicated input on GPIO35.
- SWDIO direction dedicated output on GPIO36.
- `SwdEngine` using the split-pin constructor.

Other boards retain the existing shared bidirectional SWDIO object.

- [x] **Step 2: Exclude unsupported JTAG implementation**

Keep `Config::kJtagEnabled == false` for Horco in this phase and do not instantiate the
existing JTAG adapter, which assumes one bidirectional SWDIO pin.

- [ ] **Step 3: Build the Horco firmware**

Run from `XRDAP-ESP/firmware/esp32sx` with ESP-IDF 5.5.2:

```powershell
idf.py -B build-horco `
  -D SDKCONFIG=build-horco/sdkconfig `
  -D "SDKCONFIG_DEFAULTS=sdkconfig.defaults;sdkconfig.defaults.horco_s3" `
  build
```

Expected: build exits zero and produces `build-horco/xrdap_esp32sx.elf`.

### Task 4: Verification and hardware evidence

**Files:**
- Modify: `XRDAP-ESP/docs/boards.md`
- Modify: `XRDAP-ESP/docs/boards.en.md`

- [x] **Step 1: Document exact Horco wiring**

Document the recovered pins and state that GPIO35 is input only, GPIO47 is output only,
and GPIO36 controls the external SWDIO buffer direction.

- [ ] **Step 2: Run host tests**

Run:

```powershell
cmake -S firmware/tests -B build-tests
cmake --build build-tests
ctest --test-dir build-tests --output-on-failure
```

Expected: all host tests pass.

- [ ] **Step 3: Record hardware-only checks**

Real-board verification must separately confirm:

- USB enumeration and DAP_Info.
- SWD DPIDR read on a Cortex-M target.
- Register/Flash read across the split SWDIO direction switch.
- No simultaneous drive on GPIO47 and GPIO35 during reads.
- nRESET GPIO40 and UART1 GPIO42/41.
- LED GPIO48 and K-B GPIO21.

These hardware checks are not claimed from host compilation alone.
