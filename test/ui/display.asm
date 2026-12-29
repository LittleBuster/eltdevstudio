; Minimal x86 guest to test SPICE display updates and keyboard events in QEMU.
bits 16
org 0x7c00
%define W 1920
%define H 1080
%define BG 0x0c1726
%define MINT 0x61f5c2
%define CYAN 0x45cffa

cli
xor ax, ax
mov ss, ax
mov sp, 0x7c00
mov ds, ax
mov es, ax
sti
cld
mov ax, 0x0207              ; load sectors 2-8 into 0000:7e00
mov cx, 2
mov dh, 0
mov bx, 0x7e00
int 0x13
jc $
jmp 0:display
times 510-($-$$) db 0
dw 0xaa55

%macro vbe 2
  mov dx, 0x1ce
  mov ax, %1
  out dx, ax
  inc dx
  mov ax, %2
  out dx, ax
%endmacro

%macro rect 5
  mov edi, 4*(W*(%2)+(%1))
  mov cx, %3
  mov bx, %4
  mov eax, %5
  call fill
%endmacro

%macro label 4
  mov edi, 4*(W*(%2)+(%1))
  mov si, %3
  mov eax, %4
  call text
%endmacro

display:
mov ax, 0x1130             ; save 8x16 BIOS font
mov bh, 6
int 0x10
push es
pop fs
mov [font], bp
vbe 4,0
vbe 1,W
vbe 2,H
vbe 3,32
vbe 4,1                   ; enable Bochs VBE using 64 KiB banks
mov ax, 0xa000
mov es, ax

rect 0,0,W,H,BG
rect 0,0,W,8,MINT
rect 0,H-8,W,8,CYAN
rect 0,0,8,H,MINT
rect W-8,0,8,H,CYAN
label 160,160,title,MINT
label 160,288,size,0xffffff
label 160,438,prompt,CYAN
label 160,548,key,0xffffff
rect 160,730,1600,40,0x203446
rect 160,860,320,56,0xff4848
rect 480,860,320,56,0xffc364
rect 800,860,320,56,MINT
rect 1120,860,320,56,CYAN
rect 1440,860,320,56,0xe0edf8

.loop:
hlt
mov ah, 1
int 0x16
jz .tick
xor ah, ah
int 0x16
mov [scan], ah
cmp al, 32
jae .print
mov al, '.'
.print:
mov [symbol], al
mov bx, hex
mov al, [scan]
shr al, 4
xlat
mov [code], al
mov al, [scan]
and al, 15
xlat
mov [code+1], al
label 160,548,key,0xffffff
.tick:
mov ax, [0x46c]         ; BIOS timer at 18.2 Hz
cmp ax, [last]
je .loop
mov [last], ax
movzx edi, word [pos]
add edi, 4*(W*730+160)
mov cx, 64
mov bx, 40
mov eax, 0x203446
call fill
add word [pos], 64
cmp word [pos], 4*1536
jbe .forward
mov word [pos], 0
.forward:
movzx edi, word [pos]
add edi, 4*(W*730+160)
mov eax, MINT
call fill
jmp .loop

bank:
push eax
push dx
mov dx, 0x1ce
mov ax, 5
out dx, ax
inc dx
mov eax, edi
shr eax, 16
out dx, ax
pop dx
pop eax
ret

; EDI linear byte offset, CX width, BX height, EAX color
fill:
pushad
.row:
call bank
push edi
push cx
.pixel:
mov [es:di], eax
add edi, 4
test di, di
jnz .next
call bank
.next:
loop .pixel
pop cx
pop edi
add edi, W*4
dec bx
jnz .row
popad
ret

; BIOS font scaled 4x
text:
mov [ink], eax
.char:
xor ax, ax
lodsb
test al, al
jz .done
shl ax, 4
mov bp, [font]
add bp, ax
push edi
mov dh, 16
.line:
push edi
mov dl, [fs:bp]
inc bp
mov ah, 8
.bit:
push ax
mov eax, BG
shl dl, 1
jnc .blank
mov eax, [ink]
.blank:
mov cx, 4
mov bx, 4
call fill
pop ax
add edi, 16
dec ah
jnz .bit
pop edi
add edi, 4*W*4
dec dh
jnz .line
pop edi
add edi, 32*4
jmp .char
.done:
ret

title db 'Eltex Developer Studio  /  SPICE display test',0
size db '1920 x 1080  /  32 bpp',0
prompt db 'Press any key',0
key db 'Last key   '
symbol db '-    Scan   '
code db '--',0
hex db '0123456789ABCDEF'
scan db 0
last dw 0
pos dw 0
font dw 0
ink dd 0
times 4096-($-$$) db 0
