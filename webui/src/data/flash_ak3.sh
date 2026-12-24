#!/system/bin/sh
# AK3-Sync - AK3 flash runner for the KernelSU WebUI.
#
#   sh flash_ak3.sh <workdir> <zip> <log> [slot_suffix]
#
# [slot_suffix] is the slot the user picked. It is enforced by rewriting
# SLOT_SELECT in the anykernel.sh AK3 unpacks (never in the zip itself), so
# setup_ak() lands there by AK3's own rules. Nothing else is touched: no system
# property is ever modified. Zips whose anykernel.sh does not source
# ak3-core.sh cannot be steered - that is reported, and AK3 decides.
#
# Env:
#   AK3SYNC_DEBUG=1        ask AK3 for its debugging archive (*-debugging.zip mode)
#   AK3SYNC_DEBUG_DIR=<d>  where AK3 drops that archive (default /sdcard)
#   AK3SYNC_ART_DIR=<d>    per-run artifact folder; receives the debugging
#                          archive and the raw AK3 stream, next to install.log
#   AK3SYNC_MODROOT=<dirs> module root(s) holding fallback binaries
#                          (default: /data/adb/modules/ak3-sync + this tree)
#   AK3SYNC_BLOCK=<path>   dry runs only - real AK3 reads `block=` from anykernel.sh
#
# Toolchain resolution, in order: the zip's own tools → the module's per-arch
# copies → system paths (/data/adb/ksu/bin, /data/adb/magisk, /system/bin).
# See resolve_tool(). Anything that does not actually run on this device is
# rejected and the next candidate is tried.
#
# AK3's own installer does the flashing, exactly like KernelFlasher: this script
# prepares a workdir and runs the zip's update-binary with recovery semantics.
# Everything the UI shows is appended to <log>; fd 3 carries AK3's ui_print stream.

F=$1; Z=$2; LOG=$3; SUF=$4
ART=${AK3SYNC_ART_DIR:-""}
mkdir -p "$F" 2>/dev/null
[ -n "$ART" ] && mkdir -p "$ART" 2>/dev/null
rm -f "$F/.done" "$F/.rc" 2>/dev/null
echo $$ > "$F/.pid" 2>/dev/null
exec >>"$LOG" 2>&1
exec 3>>"$LOG"

TAG='[ak3sync]'
say() { echo "$TAG $*"; }
stage() { say "stage: $1"; }
finish() {
  say "result rc=$1"
  echo "$1" > "$F/.rc" 2>/dev/null
  rm -f "$F/.pid" 2>/dev/null
  : > "$F/.done"
}
die() { say "ERROR: $*"; finish 1; exit 1; }

TMP="$F/tmp"
BB=""
MB=""

cleanup() {
  [ -n "$BB" ] || return 0
  "$BB" umount "$TMP" 2>/dev/null
  "$BB" rm -rf "$TMP" 2>/dev/null
  "$BB" mount -o ro,remount -t auto / 2>/dev/null
  rm -f "$F/busybox_ak" "$F/magiskboot_ak" "$F/update-binary" 2>/dev/null
}
trap 'say "cancelled by user"; finish 130; cleanup; exit 130' TERM INT

# --------------------------------------------------------------- toolchain --
# Resolution order, exactly as specified:
#   1. the AK3 zip's own toolchain   (tools/busybox, tools/magiskboot)
#   2. the module's per-arch copies  (/data/adb/modules/<id>/...)
#   3. system paths                  (/data/adb/ksu/bin, /data/adb/magisk, /system/bin)
MODULE_ID=ak3-sync

RAWARCH=$(uname -m 2>/dev/null)
case "$RAWARCH" in
  aarch64|arm64|arm64-v8a) ARCH=arm64 ;;
  armv7l|armv8l|armv7-a|armv5l|armeabi-v7a) ARCH=arm ;;
  x86_64|amd64) ARCH=x86_64 ;;
  i386|i486|i586|i686|x86) ARCH=x86 ;;
  *) ARCH=$RAWARCH ;;
esac
case "$ARCH" in
  arm64) ARCH_ALIASES="arm64 aarch64 arm64-v8a" ;;
  arm) ARCH_ALIASES="arm armv7 armeabi-v7a armhf" ;;
  x86_64) ARCH_ALIASES="x86_64 amd64 x64" ;;
  x86) ARCH_ALIASES="x86 i386 i686" ;;
  *) ARCH_ALIASES=$ARCH ;;
esac

STORAGE_ROOT=$(cd "$F/../.." 2>/dev/null && pwd)
MODULE_ROOTS=${AK3SYNC_MODROOT:-"/data/adb/modules/$MODULE_ID $STORAGE_ROOT"}

# Directories holding a module copy of the toolchain, arch-specific first.
module_dirs() {
  local r a
  for r in $MODULE_ROOTS; do
    for a in $ARCH_ALIASES; do
      echo "$r/bin/$a"
      echo "$r/tools/$a"
      echo "$r/lib/$a"
      echo "$r/system/bin/$a"
    done
    echo "$r/bin"
    echo "$r/tools"
    echo "$r"
    echo "$r/system/bin"
  done
}

# Last resort: whatever the root solution or the ROM provides.
system_candidates() {
  case "$1" in
    busybox) echo "/data/adb/ksu/bin/busybox /data/adb/magisk/busybox /system/bin/busybox" ;;
    *) echo "/data/adb/ksu/bin/$1 /data/adb/magisk/$1 /system/bin/$1" ;;
  esac
}

# A tool "runs" when it does not answer with shell error chatter: an arch
# mismatch ("exec format error"), a damaged file ("syntax error") or a missing
# interpreter ("not found") all disqualify a candidate. Matching on a banner
# would be fooled by the shell echoing the candidate's own path.
tool_runs() {
  local name=$1 path=$2 out
  [ -f "$path" ] || return 1
  out=$("$path" 2>&1 | head -n 3 | tr 'A-Z' 'a-z')
  case "$out" in
    *"not found"*|*"syntax error"*|*"cannot execute"*|*"exec format error"*|*"permission denied"*|*"no such file"*|*"bad system call"*|*"not executable"*)
      return 1 ;;
  esac
  case "$name" in
    busybox) "$path" true >/dev/null 2>&1 ;;
    *) [ -n "$out" ] ;;
  esac
}

# resolve_tool <name> <zip-extracted-copy> -> "<source> <path>"
resolve_tool() {
  local n=$1 zp=$2 c cand
  if tool_runs "$n" "$zp"; then
    echo "zip $zp"
    return 0
  fi
  for c in $(module_dirs); do
    for cand in "$c/$n" "$c/lib$n.so"; do
      [ -f "$cand" ] || continue
      [ -x "$cand" ] || chmod 755 "$cand" 2>/dev/null
      if tool_runs "$n" "$cand"; then
        echo "module $cand"
        return 0
      fi
      say "fallback skipped: $cand (does not run on $ARCH)" >&2
    done
  done
  for cand in $(system_candidates "$n"); do
    if tool_runs "$n" "$cand"; then
      echo "system $cand"
      return 0
    fi
  done
  say "no working $n - searched the zip, the module ($(module_dirs | tr '\n' ' ')) and $(system_candidates "$n")" >&2
  return 1
}

# busybox candidates: the root manager's own copy, then the usual Android paths,
# then one that arrived with a module.
busybox_candidates() {
  local c out=""
  for c in /data/adb/ksu/bin/busybox /data/adb/finasu/bin/busybox \
           /data/adb/ap/bin/busybox /data/adb/magisk/busybox \
           /system/bin/busybox /system/xbin/busybox /vendor/bin/busybox; do
    [ -f "$c" ] && out="$out $c"
  done
  for c in $(module_dirs); do
    for b in "$c/busybox" "$c/system/bin/busybox" "$c/system/xbin/busybox"; do
      [ -f "$b" ] && out="$out $b"
    done
  done
  local p
  p=$(command -v busybox 2>/dev/null) && out="$out $p"
  echo "$out"
}

# Can `$1` unzip? (`unzip -v` for a real binary, `--list` for an applet host.)
unzip_applet_in() {
  "$1" --list 2>/dev/null | grep -qx unzip
}

# resolve_unzip -> a command prefix ("/path/to/unzip" or "/path/to/busybox unzip")
#
# The script used a bare `unzip` and, when the device had none, reported
# "not an AK3 zip (no anykernel.sh)" - blaming a perfectly good zip for a
# missing tool. busybox almost always carries the unzip applet, so resolve the
# extractor the same way busybox and magiskboot are resolved.
resolve_unzip() {
  local p
  p=$(command -v unzip 2>/dev/null)
  [ -n "$p" ] && { echo "$p"; return 0; }
  for p in /system/bin/unzip /system/xbin/unzip /data/adb/ksu/bin/unzip \
           /data/adb/magisk/unzip $(for c in $(module_dirs); do echo "$c/unzip $c/libunzip.so"; done); do
    [ -f "$p" ] || continue
    [ -x "$p" ] || chmod 755 "$p" 2>/dev/null
    echo "$p"
    return 0
  done
  for p in $(busybox_candidates); do
    if unzip_applet_in "$p"; then echo "$p unzip"; return 0; fi
  done
  for p in /system/bin/toybox /system/xbin/toybox; do
    [ -f "$p" ] || continue
    if unzip_applet_in "$p"; then echo "$p unzip"; return 0; fi
  done
  return 1
}

# Raw name scan for a zip we cannot list: entry names sit uncompressed in the
# local headers and in the central directory, so a byte search is enough to tell
# "this zip does not contain it" from "nothing here can open a zip".
zip_has_entry() {
  [ -f "$Z" ] || return 1
  grep -a -q -m1 -- "$1" "$Z" 2>/dev/null
}

# ---------------------------------------------------------------- 1. probe ---
stage probe
REL=$(getprop ro.build.version.release 2>/dev/null)
say "device: $(getprop ro.product.device 2>/dev/null) · android ${REL:-?} · slot ${SUF:-none}"
say "kernel: $(uname -r 2>/dev/null)"
if ! (ps 2>/dev/null | grep -q zygote) && ! (ps -A 2>/dev/null | grep -q zygote); then
  [ -n "$REL" ] && die "no zygote in ps on a booted Android - AK3 would run its recovery path. Refusing."
fi

# --------------------------------------------------------------- 2. verify ---
stage verify
[ -f "$Z" ] || die "zip not found: $Z"

# What GitHub said the file is. A truncated download is the single most common
# reason a real AnyKernel3 zip "does not contain anykernel.sh", and the byte
# count is the cheapest evidence there is.
EXPECTED_BYTES=${AK3SYNC_EXPECTED_BYTES:-}
ACT_BYTES=$(wc -c < "$Z" 2>/dev/null | tr -d ' \r\n')
if [ -n "$EXPECTED_BYTES" ] && [ -n "$ACT_BYTES" ] && [ "$ACT_BYTES" != "$EXPECTED_BYTES" ]; then
  die "the package on disk is $ACT_BYTES bytes but GitHub listed $EXPECTED_BYTES - the download is incomplete. Download it again."
fi

UNZIP=$(resolve_unzip) || UNZIP=""
if [ -z "$UNZIP" ]; then
  # No extractor at all: say that, and only blame the zip if a byte scan of the
  # archive itself agrees that the entry is missing.
  if zip_has_entry 'anykernel.sh'; then
    die "no unzip on this device (no unzip binary, and no busybox with the unzip applet) - the zip cannot be unpacked. The package itself looks like a valid AnyKernel3 zip. Install a busybox module (or a root manager that ships one) and flash again."
  fi
  die "no unzip on this device (no unzip binary and no busybox unzip applet) and the zip does not contain anykernel.sh - it is either not an AnyKernel3 package or it was not downloaded completely."
fi
say "unzip: $UNZIP"

# "cannot be listed" and "listed, but has no anykernel.sh" are different facts,
# and saying the wrong one sent a user looking for a broken package instead of a
# truncated download.
ZIP_LIST=$($UNZIP -l "$Z" 2>&1)
ZIP_LIST_RC=$?
if [ "$ZIP_LIST_RC" -ne 0 ]; then
  say "zip: listing failed - $(printf '%s' "$ZIP_LIST" | tail -n 2 | tr '\n' ' ' | cut -c1-160)"
  die "the package cannot be read ($ACT_BYTES bytes) - it is damaged, truncated, or not a zip at all. Download it again."
fi
printf '%s' "$ZIP_LIST" | grep -q 'anykernel.sh' || {
  say "zip: $(printf '%s\n' "$ZIP_LIST" | awk 'NR>3 && NF>3' | wc -l | tr -d ' ') entries, none named anykernel.sh; first: $(printf '%s\n' "$ZIP_LIST" | awk 'NF>3 && NR>3 {print $NF}' | head -n 3 | tr '\n' ' ')"
  die "not an AK3 zip (no anykernel.sh) - listed with $UNZIP"
}
printf '%s' "$ZIP_LIST" | grep -q 'com/google/android/update-binary' \
  || die "not an AK3 zip (no META-INF/com/google/android/update-binary) - the archive has anykernel.sh but no installer"
say "zip: $(basename "$Z") (${ACT_BYTES:-?} bytes)"

# A zip built by "Download ZIP" nests everything under one folder. Reading
# anykernel.sh by its real entry name makes the slot logic work there too,
# instead of silently finding nothing.
AK_ENTRY=$(printf '%s\n' "$ZIP_LIST" | awk '{print $NF}' | grep -m1 'anykernel\.sh$')
[ -n "$AK_ENTRY" ] || AK_ENTRY=anykernel.sh

# Slot intent. In boot mode AK3's anykernel.sh is authoritative: setup_ak()
# takes the active slot from ro.boot.slot_suffix and only flips it when
# slot_select=inactive. The slot the UI asked for is a request, not an order.
ACTIVE_SLOT=$(getprop ro.boot.slot_suffix 2>/dev/null)
AK_ISSLOT=$($UNZIP -p "$Z" "$AK_ENTRY" 2>/dev/null | grep -im1 -E '^[[:space:]]*(IS_SLOT_DEVICE|is_slot_device)[[:space:]]*=' | cut -d= -f2- | tr -d ' \r;')
AK_SELECT=$($UNZIP -p "$Z" "$AK_ENTRY" 2>/dev/null | grep -im1 -E '^[[:space:]]*(SLOT_SELECT|slot_select)[[:space:]]*=' | cut -d= -f2- | tr -d ' \r;')
TARGET_SLOT=$ACTIVE_SLOT
[ "$AK_ISSLOT" = "0" ] && TARGET_SLOT=""
case "$AK_SELECT" in
  inactive)
    case "$ACTIVE_SLOT" in
      _a) TARGET_SLOT=_b ;;
      _b) TARGET_SLOT=_a ;;
    esac ;;
esac
say "slot: active ${ACTIVE_SLOT:-none} · anykernel.sh is_slot_device=${AK_ISSLOT:-unset} slot_select=${AK_SELECT:-unset} → target ${TARGET_SLOT:-none}"
# The user's pick wins - by rewriting the zip's own slot knob rather than lying
# about the device. AK3's anykernel.sh sets IS_SLOT_DEVICE / SLOT_SELECT and then
# sources ak3-core.sh, whose tail calls setup_ak(); an assignment inserted just
# before that source line is therefore the last word, and AK3 performs the flip.
# Only the extracted copy in $AKHOME is edited, so the zip on disk is untouched
# and there is nothing to undo when the workdir goes away.

SLOT_MODE=""
SLOT_SELECT_VAL=""
case "$AK_ISSLOT" in
  1|auto)
    if [ -n "$SUF" ]; then
      # SLOT_SELECT knows two states, and A/B has two slots: pick the active one
      # -> "active", pick the other one -> "inactive" (AK3 flips it for us).
      if [ "$SUF" = "$ACTIVE_SLOT" ]; then SLOT_SELECT_VAL=active; else SLOT_SELECT_VAL=inactive; fi
      if $UNZIP -p "$Z" "$AK_ENTRY" 2>/dev/null | grep -q 'ak3-core\.sh'; then
        SLOT_MODE=patch
        say "slot: requested boot$SUF → rewriting SLOT_SELECT=$SLOT_SELECT_VAL in the extracted anykernel.sh (was ${AK_SELECT:-unset})"
      else
        say "warning: anykernel.sh never sources ak3-core.sh - cannot rewrite SLOT_SELECT, so boot$SUF is not applied"
      fi
      if [ -n "$TARGET_SLOT" ] && [ "$SUF" != "$TARGET_SLOT" ] && [ "$SLOT_MODE" = "patch" ]; then
        say "slot: anykernel.sh alone would have written boot$TARGET_SLOT - your pick overrides it"
      fi
    fi
    ;;
  *) ;;  # no slot detection in this zip: AK3 ignores slots entirely, nothing to say
esac

# ---------------------------------------------------------------- 3. tools ---
stage tools
say "arch: $ARCH ($RAWARCH) · module roots: $MODULE_ROOTS"
$UNZIP -p "$Z" 'tools*/busybox' > "$F/busybox_ak" 2>/dev/null
$UNZIP -p "$Z" 'tools*/magiskboot' > "$F/magiskboot_ak" 2>/dev/null
$UNZIP -p "$Z" 'META-INF/com/google/android/update-binary' > "$F/update-binary" 2>/dev/null
[ -s "$F/update-binary" ] || die "could not extract update-binary from the zip"
chmod 755 "$F/busybox_ak" "$F/magiskboot_ak" "$F/update-binary" 2>/dev/null

# 1) zip -> 2) module -> 3) system
if RES=$(resolve_tool busybox "$F/busybox_ak"); then
  BB_SRC=${RES%% *}
  BB=${RES#* }
  say "busybox: $BB_SRC ($BB)"
else
  die "no usable busybox - the zip's toolchain, the module copies and the system paths all failed"
fi

if RES=$(resolve_tool magiskboot "$F/magiskboot_ak"); then
  MB_SRC=${RES%% *}
  MB=${RES#* }
  say "magiskboot: $MB_SRC ($MB)"
else
  MB=""
  say "warning: no usable magiskboot - AK3 will most likely abort while unpacking the boot image"
fi

# AK3 runs `cp`-ed tools from $AKHOME/tools: pin anything that is not already
# the zip's own copy, right before setup_bb chmods the toolchain.
# Rewriting the zip's own knob is the least invasive way to honour a slot pick:
# anykernel.sh sets IS_SLOT_DEVICE / SLOT_SELECT, then sources ak3-core.sh whose
# tail calls setup_ak() - so an assignment inserted just before the source line
# is the last word, and AK3 does the flip itself. Only the extracted copy in
# $AKHOME is touched; the zip on disk is never modified.
if [ "$SLOT_MODE" = "patch" ]; then
  cat > "$F/patch_slot.sh" 2>/dev/null <<PSEOF
#!/system/bin/sh
# usage: patch_slot.sh <anykernel.sh> <active|inactive> <log> <stamp>
AKF=\$1; SEL=\$2; PL=\$3; STAMP=\$4
t() { echo "[ak3sync] \$*" >> "\$PL"; }
[ -f "\$AKF" ] || { t "warning: extracted anykernel.sh not found - SLOT_SELECT not rewritten"; exit 3; }
grep -q 'ak3-core\.sh' "\$AKF" || { t "warning: anykernel.sh does not source ak3-core.sh - SLOT_SELECT not rewritten"; exit 4; }
sed -i '/^[[:space:]]*[Ss][Ll][Oo][Tt]_[Ss][Ee][Ll][Ee][Cc][Tt][[:space:]]*=/d' "\$AKF" 2>/dev/null || { t "warning: could not strip the old SLOT_SELECT"; exit 5; }
sed -i "/ak3-core\.sh/i SLOT_SELECT=\$SEL;" "\$AKF" 2>/dev/null || { t "warning: sed refused to insert SLOT_SELECT"; exit 6; }
grep -q "^SLOT_SELECT=\$SEL;" "\$AKF" || { t "warning: SLOT_SELECT=\$SEL is not in anykernel.sh after patching"; exit 7; }
t "slot: patched the extracted anykernel.sh → SLOT_SELECT=\$SEL"
printf '%s\n' "\$SEL" > "\$STAMP" 2>/dev/null
exit 0
PSEOF
  [ -s "$F/patch_slot.sh" ] || say "warning: could not write the anykernel.sh patch helper"
fi

PIN=""
PINNED=""
if [ "$BB_SRC" != "zip" ]; then
  PIN="cp -f \"$BB\" \"\$AKHOME/tools/busybox\"; "
  PINNED=busybox
fi
if [ -n "$MB" ] && [ "$MB_SRC" != "zip" ]; then
  PIN="${PIN}cp -f \"$MB\" \"\$AKHOME/tools/magiskboot\"; "
  PINNED="${PINNED:+$PINNED + }magiskboot"
fi
if [ "$SLOT_MODE" = "patch" ] && [ -s "$F/patch_slot.sh" ]; then
  PIN="${PIN}sh \"$F/patch_slot.sh\" \"\$AKHOME/anykernel.sh\" $SLOT_SELECT_VAL \"$LOG\" \"$F/slot_patched\"; "
  PINNED="${PINNED:+$PINNED + }SLOT_SELECT=$SLOT_SELECT_VAL"
fi
if [ -n "$PIN" ] && grep -q 'chmod -R 755 tools bin' "$F/update-binary" 2>/dev/null; then
  if sed -i "/chmod -R 755 tools bin;/i $PIN" "$F/update-binary" 2>/dev/null; then
    say "pinned into \$AKHOME/tools before setup_bb: $PINNED"
  else
    say "warning: could not pin tools (sed refused) - using whatever the zip ships"
  fi
elif [ -n "$PIN" ]; then
  say "warning: AK3's setup_bb marker not found - could not pin tools"
fi

# -------------------------------------------------------------- 4. install ---
stage install
"$BB" umount "$TMP" 2>/dev/null
"$BB" rm -rf "$TMP" 2>/dev/null
mkdir -p "$TMP" 2>/dev/null
if "$BB" mount -t tmpfs -o noatime tmpfs "$TMP" 2>/dev/null; then
  say "workdir: tmpfs (in RAM)"
else
  say "workdir: disk (tmpfs unavailable)"
fi
export AKHOME="$TMP/anykernel"
if [ "$AK3SYNC_DEBUG" = "1" ]; then
  mkdir -p /tmp 2>/dev/null
  touch /tmp/.ak3-debugging 2>/dev/null && say "debug: AK3 debugging archive requested"
else
  # AK3's update-binary only looks for this side file. Left behind by an
  # earlier debug run it makes every later run build an archive nobody asked
  # for, so clear it when debugging is off.
  rm -f /tmp/.ak3-debugging 2>/dev/null
fi
say "update-binary 3 3 $(basename "$Z")"
# Only AK3's own ui_print stream (fd 3) is shown. update-binary's stdout and
# stderr carry magiskboot dumps, dd counters and shell noise - those go to a
# side file, and are shown only when the debugging archive is requested.
[ -n "$ART" ] && RAWLOG="$ART/ak3-stdout.log"
RAWLOG="${RAWLOG:-$F/ak3-stdout.log}"
: > "$RAWLOG" 2>/dev/null
if [ "$AK3SYNC_DEBUG" = "1" ]; then
  "$BB" ash "$F/update-binary" 3 3 "$Z" 3>>"$LOG"
else
  "$BB" ash "$F/update-binary" 3 3 "$Z" 3>>"$LOG" >>"$RAWLOG" 2>&1
fi
RC=$?
say "update-binary exited rc=$RC"
# On failure the hidden stream is the only evidence - show its tail.
if [ "$RC" -ne 0 ] && [ "$AK3SYNC_DEBUG" != "1" ] && [ -s "$RAWLOG" ]; then
  say "AK3 output tail (exit $RC):"
  tail -n 10 "$RAWLOG"
fi
if [ "$AK3SYNC_DEBUG" != "1" ] && [ -s "$RAWLOG" ]; then
  say "AK3 stdout/stderr: $(wc -l < "$RAWLOG" 2>/dev/null | tr -d ' ') lines kept out of this view - enable the debugging archive to see them"
fi
if [ "$SLOT_MODE" = "patch" ]; then
  # The patch helper writes this stamp only after re-reading the file it just
  # edited, which is the file anykernel.sh goes on to source. Checking $AKHOME
  # here instead would always fail: AK3 removes its own work dir on the way out.
  if [ "$(cat "$F/slot_patched" 2>/dev/null)" = "$SLOT_SELECT_VAL" ]; then
    say "slot: verified - SLOT_SELECT=$SLOT_SELECT_VAL was in place when anykernel.sh ran · effective target boot$SUF"
  else
    say "warning: SLOT_SELECT was not rewritten - boot$SUF may not be the slot AK3 wrote"
  fi
fi

# ---------------------------------------------------------------- 5. debug ---
if [ "$AK3SYNC_DEBUG" = "1" ]; then
  stage debug
  # AK3 builds its archive in $DDIR itself (update-binary hardcodes DIR=/sdcard).
  # Copy, never move: the original stays where AK3 put it, and the run's own
  # folder keeps the log and the archive together.
  DDIR="${AK3SYNC_DEBUG_DIR:-/sdcard}"
  DDEST="${ART:-$F/debug}"
  mkdir -p "$DDEST" 2>/dev/null
  # /sdcard accumulates one archive per debug run, so take only the newest -
  # AK3 has just written it - and drop anything a previous run left here.
  NEW=$(ls -t "$DDIR"/anykernel3-*-debug.tgz 2>/dev/null | head -n 1)
  if [ -n "$NEW" ] && [ -f "$NEW" ]; then
    rm -f "$DDEST"/anykernel3-*-debug.tgz 2>/dev/null
    cp -f "$NEW" "$DDEST/" 2>/dev/null &&
      say "debug archive: $(basename "$NEW") (kept in $DDEST, original left in $DDIR)"
  else
    say "warning: no debugging archive appeared in $DDIR"
  fi
fi

# The side file must not outlive the run either.
[ "$AK3SYNC_DEBUG" = "1" ] && rm -f /tmp/.ak3-debugging 2>/dev/null

# --------------------------------------------------------------- 6. wrap up --
stage cleanup
cleanup
finish "$RC"
