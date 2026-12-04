/* SPDX-License-Identifier: MIT
 * CMSIS loader for the Geehy main Flash controllers. The host checks
 * the MCU identity before calling it. Lock between operations because
 * probe-rs can abort a batch without calling UnInit.
 */
#include <stdint.h>

#define FLASH_START 0x08000000u
#define KEY1 0x45670123u
#define KEY2 0xcdef89abu
#define KEY (FMC + 0x04u)
#define STATUS (FMC + 0x0cu)
#define CONTROL (FMC + 0x10u)
#define PROGRAM 1u
#define ERASE 2u
#ifndef WAIT_LIMIT
#define WAIT_LIMIT 4000000u
#endif

#ifdef SECTOR_CONTROLLER
#define FMC 0x40023c00u
#define BUSY (1u << 16)
#define ERRORS 0xf2u
#define CLEAR (ERRORS | 1u)
#define LOCK (1u << 31)
#define START (1u << 16)
#define OPTIONS (FMC + 0x14u)
#define SIZE_REGISTER 0x1fff7a20u
#define SIZE_SHIFT 16u
typedef uint8_t Word;
#else
#define FMC 0x40022000u
#define BUSY 1u
#define ERRORS 0x14u
#define CLEAR (ERRORS | 0x20u)
#define LOCK 0x80u
#define START 0x40u
#define ERASE_ADDRESS (FMC + 0x14u)
#define OPTIONS (FMC + 0x1cu)
#define SIZE_SHIFT 0u
typedef uint16_t Word;
#endif

#ifdef REGISTER_MODEL
uint32_t read_reg(uint32_t address);
void write_reg(uint32_t address, uint32_t value);
void write_flash(uint32_t address, Word value);
#else
static uint32_t read_reg(uint32_t address) {
    return *(volatile const uint32_t *)(uintptr_t)address;
}

static void write_reg(uint32_t address, uint32_t value) {
    *(volatile uint32_t *)(uintptr_t)address = value;
}

static void write_flash(uint32_t address, Word value) {
    *(volatile Word *)(uintptr_t)address = value;
}
#endif

static int wait_idle(void) {
    for (uint32_t remaining = WAIT_LIMIT; remaining != 0; --remaining) {
        if ((read_reg(STATUS) & BUSY) == 0) return 0;
    }
    return 1;
}

static int read_protected(void) {
#ifdef SECTOR_CONTROLLER
    return ((read_reg(OPTIONS) >> 8) & 0xffu) != 0xaau;
#else
    return (read_reg(OPTIONS) & PROTECTION_MASK) != 0;
#endif
}

static int in_flash(uint32_t address, uint32_t length) {
    uint32_t kib = (read_reg(SIZE_REGISTER) >> SIZE_SHIFT) & 0xffffu;
    uint32_t end = FLASH_START + kib * 1024u;
    return kib != 0 && kib <= MAX_KIB &&
        length != 0 && address >= FLASH_START && address < end && length <= end - address;
}

static int unlock(void) {
    if (wait_idle() || read_protected()) return 1;
    if ((read_reg(CONTROL) & LOCK) != 0) {
        write_reg(KEY, KEY1);
        write_reg(KEY, KEY2);
        if ((read_reg(CONTROL) & LOCK) != 0) return 1;
    }
    write_reg(STATUS, CLEAR);
    return 0;
}

static int lock(void) {
    // CONTROL is inaccessible while busy. A timeout terminates the transaction.
    if (wait_idle()) return 1;
    write_reg(CONTROL, LOCK);
    return (read_reg(CONTROL) & LOCK) == 0;
}

int Init(uint32_t address, uint32_t clock, uint32_t operation) {
    (void)clock;
    (void)operation;
    return address != FLASH_START || !in_flash(address, 1) || wait_idle() || read_protected();
}

int UnInit(uint32_t operation) {
    (void)operation;
    return lock();
}

int EraseSector(uint32_t address) {
    if (address < FLASH_START) return 1;
    uint32_t offset = address - FLASH_START;
    uint32_t command = ERASE;
#ifdef SECTOR_CONTROLLER
    uint32_t sector;
    uint32_t page_size;
    if (offset < 0x10000u) {
        sector = offset >> 14;
        page_size = 0x4000u;
    } else if (offset < 0x20000u) {
        sector = 4;
        page_size = 0x10000u;
    } else {
        sector = 4 + (offset >> 17);
        page_size = 0x20000u;
    }
    command |= sector << 3;
#else
    const uint32_t page_size = ERASE_SIZE;
#endif
    if ((offset & (page_size - 1u)) != 0 || !in_flash(address, page_size) || unlock()) return 1;
    write_reg(CONTROL, command);
#ifndef SECTOR_CONTROLLER
    write_reg(ERASE_ADDRESS, address);
#endif
    write_reg(CONTROL, command | START);
    if (wait_idle()) return 1;
    uint32_t errors = read_reg(STATUS) & ERRORS;
    return lock() || errors != 0;
}

int ProgramPage(uint32_t address, uint32_t size, const uint8_t *data) {
    const uint32_t width = sizeof(Word);
    if (((address | size) & (width - 1u)) != 0) return 1;
    if (size > 256u || !in_flash(address, size) || unlock()) return 1;
    write_reg(CONTROL, PROGRAM);
    uint32_t errors = 0;
    for (uint32_t offset = 0; offset < size; offset += width) {
        Word value = data[offset];
#ifndef SECTOR_CONTROLLER
        value |= (Word)data[offset + 1] << 8;
#endif
        if (value == (Word)~(Word)0) continue;
        write_flash(address + offset, value);
        if (wait_idle()) return 1;
        errors = read_reg(STATUS) & ERRORS;
        if (errors != 0) break;
    }
    return lock() || errors != 0;
}
