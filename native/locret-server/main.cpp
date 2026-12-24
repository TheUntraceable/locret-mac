// Hosts llama.cpp's server inside this process: `locret-server <model folder> <socket name> <llama-server args>`,
// started in the folder the socket goes in. llama-server's own main() only calls llama_server(), so being that
// main instead of spawning it leaves one process: nothing can end up running without the watch and the sandbox.
#include <mach-o/dyld.h>
#include <sys/event.h>
#include <sys/param.h>
#include <unistd.h>

#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <string>
#include <thread>
#include <vector>

int llama_server(int argc, char **argv);

extern "C" int sandbox_init_with_parameters(const char *profile, uint64_t flags, const char *const parameters[],
                                            char **errorbuf);

// Everything is refused unless allowed here: no network but the one socket, no other process, no user's file but
// the model's, no Apple events. Apple's own system.sb and system-graphics carry what any process and Metal need on
// the macOS this runs on; they also let a process reach services that write logs, open apps or use the network for
// it, so which services it may talk to is said again in full. A deny only takes back an earlier allow if it has a
// filter, hence the empty prefixes.
static const char *const kProfile = R"((version 1)
(deny default)
(import "system.sb")
(system-graphics)
(allow signal process-info* (target self))

(deny mach-lookup (global-name-prefix "") (local-name-prefix "") (xpc-service-name-prefix ""))
(allow mach-lookup
  (xpc-service-name "com.apple.MTLCompilerService")
  (global-name "com.apple.cfprefsd.agent" "com.apple.cfprefsd.daemon" "com.apple.cvmsServ"
    "com.apple.gpumemd.source" "com.apple.system.notification_center"))

; Without its own folder this program has no main bundle, and Metal crashes looking for one.
(allow file-read* (subpath (param "MODEL")) (subpath (param "PROGRAM")))
(allow file-read-metadata
  (path-ancestors (param "MODEL")) (path-ancestors (param "PROGRAM")) (path-ancestors (param "SOCKET"))
  (path-ancestors (param "CACHE0")))

(deny network-outbound (literal "/private/var/run/syslog"))
(allow network-bind network-inbound (literal (param "SOCKET")))
(allow file-read-metadata file-write-create file-write-unlink (literal (param "SOCKET")))

(deny file-write-create (prefix "/cores/"))
(define caches (require-any
  (subpath (param "CACHE0")) (subpath (param "CACHE1")) (subpath (param "CACHE2"))
  (subpath (param "CACHE3")) (subpath (param "CACHE4")) (subpath (param "CACHE5"))))
(allow file-read* file-write* caches)
; Metal's compiler is another process, which is lent the same folders.
(allow file-issue-extension
  (require-all (extension-class "com.apple.app-sandbox.read-write") caches))
)";

[[noreturn]] static void fail(const char *what, const char *detail) {
  fprintf(stderr, "locret-server: %s: %s\n", what, detail);
  _exit(70);
}

static std::string real(const char *path) {
  char resolved[PATH_MAX];
  if (!realpath(path, resolved)) fail("no such folder", path);
  return resolved;
}

static std::string program_folder() {
  char path[PATH_MAX];
  uint32_t size = sizeof path;
  if (_NSGetExecutablePath(path, &size) != 0) fail("path too long", "program");
  const std::string program = real(path);
  return program.substr(0, program.rfind('/'));
}

/// Locret can be killed or crash without a word, and children outlive their parent on macOS. The kernel reports
/// the parent's exit however it came about.
static void end_with_parent(pid_t parent) {
  const int queue = kqueue();
  struct kevent change;
  EV_SET(&change, parent, EVFILT_PROC, EV_ADD | EV_ONESHOT, NOTE_EXIT, 0, nullptr);
  if (queue < 0 || kevent(queue, &change, 1, nullptr, 0, nullptr) != 0) fail("cannot watch", "parent");
  // The parent may have gone before this program started, or before the watch was set.
  if (parent == 1 || getppid() != parent) _exit(0);
  std::thread([queue] {
    struct kevent event;
    while (kevent(queue, nullptr, 0, &event, 1, nullptr) < 0 && errno == EINTR) {
    }
    _exit(0);
  }).detach();
}

static void enter_sandbox(const std::string &model, const std::string &socket) {
  char cache[PATH_MAX];
  if (confstr(_CS_DARWIN_USER_CACHE_DIR, cache, sizeof cache) == 0) fail("no cache folder", "");
  const std::string caches = real(cache);
  // Compiled Metal shaders; without them every start compiles them again. Which folder macOS uses depends on
  // whether it takes this for a program of its own or for part of the app.
  std::vector<std::string> values{"MODEL", model, "PROGRAM", program_folder(), "SOCKET", socket};
  int index = 0;
  for (const char *owner : {"", "/app.locret.desktop", "/app.locret.desktop.server"})
    for (const char *folder : {"/com.apple.metal", "/com.apple.metalfe"}) {
      values.push_back("CACHE" + std::to_string(index++));
      values.push_back(caches + owner + folder);
    }
  std::vector<const char *> parameters;
  for (const auto &value : values) parameters.push_back(value.c_str());
  parameters.push_back(nullptr);
  char *error = nullptr;
  if (sandbox_init_with_parameters(kProfile, 0, parameters.data(), &error) != 0)
    fail("sandbox unavailable", error ? error : "");
}

int main(int argc, char **argv) {
  if (argc < 3) fail("usage", "locret-server <model folder> <socket name> [llama-server arguments]");
  end_with_parent(getppid());
  enter_sandbox(real(argv[1]), real(".") + "/" + argv[2]);

  std::vector<char *> args{argv[0]};
  args.insert(args.end(), argv + 3, argv + argc);
  std::string host = "--host";
  args.push_back(host.data());
  args.push_back(argv[2]);
  const int count = static_cast<int>(args.size());
  args.push_back(nullptr);
  return llama_server(count, args.data());
}
