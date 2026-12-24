# SPDX-License-Identifier: BSD-3-Clause
# Copyright (c) 2021 HPMicro

# EVK reset-init clock setup only. Flash programming uses on-chip RAM.
$_TARGET0 configure -event reset-init {
    mww 0xF4000800 0xFFFFFFFF
    mww 0xF4000810 0xFFFFFFFF
    mww 0xF4000820 0xFFFFFFFF
    mww 0xF4000830 0xFFFFFFFF
}
