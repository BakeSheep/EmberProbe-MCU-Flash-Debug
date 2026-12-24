"""Exercise the patched OpenOCD TCP read/write functions with short I/O."""
import subprocess
import sys
import tempfile
from pathlib import Path

code = Path(sys.argv[1]).read_text(encoding="utf8")
setup = r"""
#include <assert.h>
#include <errno.h>
#include <stdint.h>
#include <stdbool.h>
#include <string.h>
#include <sys/select.h>
#include <sys/socket.h>
#define ERROR_OK 0
#define STRINGIFY(x) #x
#define stringify(x) STRINGIFY(x)
#define ERROR_FAIL -1
#define ERROR_TIMEOUT_REACHED -2
#define MAX(a,b) ((a)>(b)?(a):(b))
#define LOG_ERROR(...) ((void)0)
static int64_t ticks;
static int64_t timeval_ms(void) {return ticks++;}
static uint16_t le_to_h_u16(uint8_t *b) {uint16_t x;memcpy(&x,b,2);return x;}
static uint32_t le_to_h_u32(uint8_t *b) {uint32_t x;memcpy(&x,b,4);return x;}
static void h_u32_to_le(uint8_t *b,uint32_t n) {memcpy(b,&n,4);}
static void h_u16_to_le(uint8_t *b,uint16_t n) {memcpy(b,&n,2);}
enum cmsis_dap_blocking { CMSIS_DAP_NON_BLOCKING, CMSIS_DAP_BLOCKING };
struct cmsis_dap {
    struct cmsis_dap_backend_data *bdata;
    uint8_t *packet_buffer,*command,*response;
    unsigned int packet_buffer_size,packet_usable_size;
};
static uint8_t sink[128];
static int sent,stop_at = -1;
static int write_socket(int fd, void *buf, unsigned n) {
    if(sent==stop_at) {errno=EPIPE;return -1;}
    if(n>2)n=2;
    memcpy(sink+sent,buf,n);
    sent+=n;
    return n;
}
"""
test = r"""
int main(void) {
    int fd[2];assert(!socketpair(AF_UNIX,SOCK_STREAM|SOCK_NONBLOCK,0,fd));
    uint8_t buf[128]={0},rx[128]={0};
    struct cmsis_dap_backend_data io={.sockfd=fd[0],.rx=rx};
    struct cmsis_dap dap={&io,buf,buf+8,buf+8,128,120};
    cmsis_dap_tcp_min_timeout_ms=1;
    assert(cmsis_dap_tcp_read(&dap,5,CMSIS_DAP_BLOCKING)==ERROR_TIMEOUT_REACHED);
    assert(!io.failed && io.used==0);
    const uint8_t frames[]={'D','A','P',0,3,0,2,0,0,1,6,'D','A','P',0,2,0,2,0,3,0};
    for (int i=0;i<10;i++) {
        assert(send(fd[1],frames+i,1,0)==1);
        assert(cmsis_dap_tcp_read(&dap,100,CMSIS_DAP_NON_BLOCKING)==ERROR_TIMEOUT_REACHED);
        assert(io.used==i+1);
    }
    dap.command[0]=0; dap.command[1]=254;
    assert(cmsis_dap_tcp_write(&dap,2,200)==10);
    const uint8_t req[]={'D','A','P',0,2,0,1,0,0,254};
    assert(sent==10 && !memcmp(sink,req,10));
    assert(send(fd[1],frames+10,11,0)==11);
    assert(cmsis_dap_tcp_read(&dap,100,CMSIS_DAP_NON_BLOCKING)==11);
    assert(!memcmp(buf,frames,11));
    assert(cmsis_dap_tcp_read(&dap,100,CMSIS_DAP_BLOCKING)==10);
    assert(!memcmp(buf,frames+11,10));
    const uint8_t offer[]={'D','A','P',0,9,0,2,0,0,2,0,4,'D','A','P','P',1};
    dap.command[0]=0; dap.command[1]=255;
    assert(cmsis_dap_tcp_write(&dap,2,200)==10);
    assert(send(fd[1],offer,sizeof(offer),0)==sizeof(offer));
    assert(cmsis_dap_tcp_read(&dap,100,CMSIS_DAP_BLOCKING)==sizeof(offer));
    dap.command[0]=0; dap.command[1]=240;
    assert(cmsis_dap_tcp_write(&dap,2,200)==10);
    assert(send(fd[1],frames,11,0)==11);
    assert(cmsis_dap_tcp_read(&dap,100,CMSIS_DAP_BLOCKING)==11);
    dap.command[0]=0; dap.command[1]=254;
    assert(cmsis_dap_tcp_write(&dap,2,200)==15);
    assert(!memcmp(sink+sent-5,"DAPP\1",5));
    assert(cmsis_dap_tcp_write(&dap,2,200)==10);
    stop_at=sent+4;
    assert(cmsis_dap_tcp_write(&dap,2,200)==ERROR_FAIL && io.failed);
    assert(cmsis_dap_tcp_write(&dap,2,200)==ERROR_FAIL && sent==stop_at);
    struct cmsis_dap_backend_data next={.sockfd=fd[0],.rx=rx};
    dap.bdata=&next;
    assert(send(fd[1],frames,9,0)==9);
    assert(cmsis_dap_tcp_read(&dap,5,CMSIS_DAP_BLOCKING)==ERROR_FAIL && next.failed);
    assert(cmsis_dap_tcp_write(&dap,2,200)==ERROR_FAIL && sent==stop_at);
    return 0;
}
"""
with tempfile.TemporaryDirectory() as tmp:
    source = Path(tmp) / "test.c"
    source.write_text(setup + code[code.index("#define DAP_PKT_HDR_SIGNATURE"):code.index("static void cmsis_dap_tcp_close")]
                      + code[code.index("static bool tcp_retryable"):code.index("static int cmsis_dap_tcp_alloc", code.index("static bool tcp_retryable"))] + test)
    binary = Path(tmp) / "check"
    subprocess.run(["cc", "-Wall", "-Wno-unused-variable", str(source), "-o", str(binary)], check=True)
    subprocess.run([str(binary)], timeout=5, check=True)
    print("PASS idle and partial timeouts, fragmented RX, interleaved TX, coalescing, short sends and failure latch")
