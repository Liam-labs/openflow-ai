"""A terminal wheel scrolls tmux history, never a model's prompt history."""
import fcntl
import os
from pathlib import Path
import pty
import select
import struct
import subprocess
import sys
import tempfile
import termios
import time
import unittest
from unittest import mock

from agentd.tmuxhold import Holder

class WheelScroll(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        self.holder=Holder(socket='wheel-'+self.root.name)
        self.addCleanup(self.holder.kill_server)
        self.master=None
        self.client=None
        self.addCleanup(self.detach)

    def detach(self):
        if self.client is not None:
            self.client.terminate()
            try:self.client.wait(timeout=3)
            except subprocess.TimeoutExpired:self.client.kill();self.client.wait()
        if self.master is not None:
            os.close(self.master)
            self.master=None

    def start(self, app_mouse=False):
        fixture=self.root/'app.py'
        fixture.write_text("""import os,sys,tty,time
from pathlib import Path
tty.setraw(sys.stdin.fileno())
print('SCROLL_HISTORY_FIRST',flush=True)
for n in range(150):print('conversation history line '+str(n),flush=True)
if sys.argv[2]=='yes':print('\\x1b[?1000h\\x1b[?1006h',end='',flush=True)
print('LIVE_PROMPT',flush=True)
while True:
 data=os.read(sys.stdin.fileno(),4096)
 with open(sys.argv[1],'ab') as f:f.write(data)
""")
        self.input=self.root/'input'
        self.holder.new_session('agent',str(self.root),[sys.executable,str(fixture),str(self.input),'yes' if app_mouse else 'no'])
        self.holder._t('resize-window','-t','agent','-x','80','-y','20')
        self.master,slave=pty.openpty()
        fcntl.ioctl(slave,termios.TIOCSWINSZ,struct.pack('HHHH',24,80,0,0))
        self.client=subprocess.Popen(['tmux','-L',self.holder.socket,'attach-session','-t','agent'],stdin=slave,stdout=slave,stderr=slave,env={**os.environ,'TERM':'xterm-256color'},start_new_session=True)
        os.close(slave)
        return self.read_client(.4)

    def read_client(self, seconds):
        data=b'';end=time.monotonic()+seconds
        while time.monotonic()<end:
            ready,_,_=select.select([self.master],[],[],min(.05,max(0,end-time.monotonic())))
            if ready:
                try:data+=os.read(self.master,65536)
                except OSError:break
        return data

    def mode(self):
        return self.holder._t('display-message','-p','-t','agent','#{pane_in_mode} #{scroll_position}')[1].strip()

    def wheel(self, up=True):
        # Windows Terminal sends mouse packets when tmux requests mouse tracking.
        # With tracking off it instead sends Up/Down in the alternate screen.
        tracking=self.holder._t('show-options','-A','-v','-t','agent','mouse')[1].strip()=='on'
        data=(b'\x1b[<64;10;10M' if up else b'\x1b[<65;10;10M') if tracking else (b'\x1b[A' if up else b'\x1b[B')
        os.write(self.master,data)
        self.read_client(.15)

    def assert_scroll(self, app_mouse):
        output=self.start(app_mouse)
        self.assertIn(b'?1006h',output,'tmux must request mouse reports instead of alternate-scroll arrow keys')
        self.wheel()
        self.assertTrue(self.mode().startswith('1 '),self.mode())
        position=int(self.mode().split()[1])
        self.assertGreater(position,0)
        self.assertFalse(self.input.exists(),'wheel reached application input')
        for _ in range(10):self.wheel(False)
        self.assertEqual(self.mode().split()[0],'0','wheel down returns to live output')
        self.assertFalse(self.input.exists(),'wheel down reached application input')
        os.write(self.master,b'x')
        self.read_client(.15)
        self.assertEqual(self.input.read_bytes(),b'x','ordinary typing still reaches the prompt')

    def test_wheel_scrolls_history_without_recalling_prompt_input(self):
        self.assert_scroll(False)

    def test_wheel_stays_in_tmux_even_when_the_program_requests_mouse_events(self):
        self.assert_scroll(True)

    def test_old_mouse_off_behavior_reproduces_up_arrow_input(self):
        self.start(False)
        self.holder._t('set-option','-g','mouse','off')
        self.read_client(.1)
        self.wheel()
        self.assertEqual(self.input.read_bytes(),bytes([27,91,65]))

    def test_an_attached_client_switches_to_history_without_reopening(self):
        self.start(False)
        self.holder._t('set-option','-g','mouse','off')
        self.read_client(.1)
        self.wheel()
        self.assertEqual(self.input.read_bytes(),bytes([27,91,65]))
        self.holder.configure_scrolling()
        update=self.read_client(.2)
        self.assertIn(bytes([27])+b'[?1006h',update)
        self.wheel()
        self.assertTrue(self.mode().startswith('1 '),self.mode())
        self.assertEqual(self.input.read_bytes(),bytes([27,91,65]),'after reconfiguration the wheel must add no prompt input')

    def test_settings_are_reapplied_to_a_surviving_server(self):
        self.holder.ensure_server()
        self.holder._t('set-option','-g','mouse','off')
        replacement=Holder(socket=self.holder.socket)
        replacement.ensure_server()
        self.assertEqual(replacement._t('show-option','-g','-v','mouse')[1].strip(),'on')
        self.assertEqual(replacement._t('show-option','-g','-v','history-limit')[1].strip(),'10000')
