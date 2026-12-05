/* SPDX-License-Identifier: MIT */
#include <assert.h>
#include <stdio.h>
#include <string.h>

#define REGISTER_MODEL
#define WAIT_LIMIT 32u
#include "apm32-flash.c"

static uint8_t flash[MAX_KIB * 1024u];
static uint32_t capacity;
static uint32_t status;
static uint32_t control;
static uint32_t options;
static uint32_t erase_offset;
static uint32_t erase_size;
static uint32_t key_count;
static uint32_t busy_reads;
static uint32_t write_count;
static int unlock_fails;
static int operation_fails;

uint32_t read_reg(uint32_t address) {
    switch (address) {
    case STATUS:
        if (busy_reads != 0) {
            --busy_reads;
            return status | BUSY;
        }
        return status;
    case CONTROL:
        assert(busy_reads == 0);
        return control;
    case OPTIONS:
        assert(busy_reads == 0);
        return options;
    case SIZE_REGISTER:
        return capacity << SIZE_SHIFT;
    default:
        assert(!"Unexpected register read");
        return 0;
    }
}

void write_reg(uint32_t address, uint32_t value) {
    assert(busy_reads == 0);
    switch (address) {
    case KEY:
        assert((control & LOCK) != 0);
        assert(value == (key_count % 2 ? KEY2 : KEY1));
        if (++key_count % 2 == 0 && !unlock_fails) control &= ~LOCK;
        return;
    case STATUS:
        assert(value == CLEAR);
        status &= ~value;
        return;
#ifndef SECTOR_CONTROLLER
    case ERASE_ADDRESS:
        assert(control == ERASE);
        erase_offset = value - FLASH_START;
        erase_size = ERASE_SIZE;
        return;
#endif
    case CONTROL:
        assert((control & LOCK) == 0 || value == LOCK);
        control = value;
        if ((value & START) == 0) return;
        assert((value & (ERASE | PROGRAM)) == ERASE);
#ifdef SECTOR_CONTROLLER
        const uint32_t sector = (value >> 3) & 15u;
        if (sector < 4) {
            erase_size = 16 * 1024u;
            erase_offset = sector * erase_size;
        } else if (sector == 4) {
            erase_offset = 64 * 1024u;
            erase_size = 64 * 1024u;
        } else {
            erase_size = 128 * 1024u;
            erase_offset = (sector - 4) * erase_size;
        }
#endif
        assert(erase_offset + erase_size <= capacity * 1024u);
        if (operation_fails) status |= 1u << 4;
        else memset(flash + erase_offset, 0xff, erase_size);
        control &= ~START;
        busy_reads = 2;
        ++write_count;
        return;
    default:
        assert(!"Unexpected register write");
    }
}

void write_flash(uint32_t address, Word value) {
    assert(control == PROGRAM);
    uint32_t offset = address - FLASH_START;
    assert(offset + sizeof(value) <= capacity * 1024u);
    for (unsigned i = 0; i < sizeof(value); ++i) assert(flash[offset + i] == 0xff);
    if (operation_fails) status |= 1u << 4;
    else {
        for (unsigned i = 0; i < sizeof(value); ++i) flash[offset + i] = (uint8_t)(value >> (8 * i));
    }
    busy_reads = 1;
    ++write_count;
}

int main(void) {
    capacity = MAX_KIB / 2;
    control = LOCK;
#ifdef SECTOR_CONTROLLER
    const uint32_t page = 0x20000;
    const uint32_t sector_size = 0x20000;
    options = 0xaa00;
#else
    const uint32_t page = ERASE_SIZE;
    const uint32_t sector_size = ERASE_SIZE;
#endif
    const uint32_t address = FLASH_START + page;
    const uint32_t end = FLASH_START + capacity * 1024u;
    const uint8_t bytes[] = { 0x10, 0x20, 0xff, 0xff, 0x34, 0x12, 0x78, 0x56 };

    assert(Init(FLASH_START, 0, 1) == 0);
    assert(EraseSector(address + 1) != 0);
    assert(EraseSector(0) != 0);
    assert(EraseSector(end) != 0);
    assert(ProgramPage(end - 2, sizeof(bytes), bytes) != 0);
    assert(ProgramPage(0x1ffff800u, sizeof(bytes), bytes) != 0);
    assert(ProgramPage(address, 0, bytes) != 0);
    assert(key_count == 0 && write_count == 0);

    assert(EraseSector(address) == 0);
    assert(control == LOCK && key_count == 2 && write_count == 1);
    assert(flash[page - 1] == 0 && flash[page] == 0xff);
    assert(flash[page + sector_size - 1] == 0xff && flash[page + sector_size] == 0);
    assert(ProgramPage(address, sizeof(bytes), bytes) == 0);
    assert(memcmp(flash + page, bytes, sizeof(bytes)) == 0);
    assert(control == LOCK && key_count == 4 && write_count == 1 + 6 / sizeof(Word));

    const uint32_t previous_options = options;
    options ^= 2u << (SIZE_SHIFT == 16 ? 8 : 0);
    assert(Init(FLASH_START, 0, 1) != 0);
    assert(EraseSector(address) != 0);
    assert(key_count == 4 && control == LOCK);
    options = previous_options;

    busy_reads = WAIT_LIMIT + 1;
    assert(EraseSector(address) != 0);
    assert(busy_reads == 1 && key_count == 4);
    busy_reads = 0;
    unlock_fails = 1;
    assert(EraseSector(address) != 0);
    assert(key_count == 6 && control == LOCK);
    unlock_fails = 0;
    operation_fails = 1;
    assert(EraseSector(address) != 0);
    assert(control == LOCK && (status & ERRORS) != 0);
    assert(memcmp(flash + page, bytes, sizeof(bytes)) == 0);
    operation_fails = 0;
    assert(EraseSector(address) == 0);
    operation_fails = 1;
    const uint32_t writes_before = write_count;
    assert(ProgramPage(address, sizeof(bytes), bytes) != 0);
    assert(write_count == writes_before + 1 && flash[page] == 0xff && control == LOCK);
    assert(UnInit(1) == 0);
    puts("APM32 Flash register model passed");
    return 0;
}
