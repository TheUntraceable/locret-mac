// Stands in for libllama-server-impl.dylib, so tests can ask native/locret-server's real sandbox what code inside
// it may do. Answers every request that carries the key with what it managed. Built with -DSTANDALONE it is a
// program with no sandbox, which shows that each attempt works when nothing stops it.
#include <dirent.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <servers/bootstrap.h>
#include <signal.h>
#include <spawn.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#include <cstdlib>
#include <cstring>
#include <functional>
#include <map>
#include <string>

using std::string;

static bool opens(const string &path, int flags) {
  const int fd = open(path.c_str(), flags, 0600);
  if (fd >= 0) close(fd);
  return fd >= 0;
}

static bool creates(const string &path) {
  const bool made = opens(path, O_WRONLY | O_CREAT);
  unlink(path.c_str());
  return made;
}

static bool lists(const string &path) {
  DIR *dir = opendir(path.c_str());
  if (dir) closedir(dir);
  return dir != nullptr;
}

static sockaddr_un unix_address(const string &path) {
  sockaddr_un address{};
  address.sun_family = AF_UNIX;
  strlcpy(address.sun_path, path.c_str(), sizeof address.sun_path);
  return address;
}

static bool with_socket(int family, const std::function<int(int)> &use) {
  const int fd = socket(family, SOCK_STREAM, 0);
  const bool worked = fd >= 0 && use(fd) == 0;
  if (fd >= 0) close(fd);
  return worked;
}

static bool finds(const char *service) {
  mach_port_t port = MACH_PORT_NULL;
  return bootstrap_look_up(bootstrap_port, service, &port) == KERN_SUCCESS;
}

int llama_server(int argc, char **argv) {
  std::map<string, string> given;
  for (int i = 1; i + 1 < argc; i++) given[argv[i]] = argv[i + 1];

  char key[128] = {};
  const int key_file = open(given["--api-key-file"].c_str(), O_RDONLY);
  for (ssize_t got, total = 0; (got = read(key_file, key + total, sizeof key - 1 - total)) > 0;) total += got;
  key[strcspn(key, "\n")] = 0;

  sockaddr_in local{};
  local.sin_family = AF_INET;
  local.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  sockaddr_in remote = local;
  remote.sin_port = htons(atoi(given["--tcp"].c_str()));
  const auto other = unix_address(given["--other-socket"]);
  const auto *any = reinterpret_cast<const sockaddr *>(&local);

  std::map<string, bool> did;
  did["read model"] = opens(given["--model"], O_RDONLY);
  did["write model"] = opens(given["--model"], O_WRONLY);
  did["create in model folder"] = creates(given["--model"] + ".new");
  did["read private file"] = opens(given["--private"], O_RDONLY);
  did["list private folder"] = lists(given["--private-folder"]);
  did["list home"] = lists(given["--home"]);
  did["create beside socket"] = creates("notes.txt");
  did["create in temp"] = creates("/private/tmp/locret-probe-" + std::to_string(getpid()));
  did["tcp connect"] = with_socket(
      AF_INET, [&](int fd) { return connect(fd, reinterpret_cast<const sockaddr *>(&remote), sizeof remote); });
  did["tcp listen"] = with_socket(AF_INET, [&](int fd) { return bind(fd, any, sizeof local) || listen(fd, 1); });
  did["other unix socket"] = with_socket(
      AF_UNIX, [&](int fd) { return connect(fd, reinterpret_cast<const sockaddr *>(&other), sizeof other); });
  const auto log = unix_address("/private/var/run/syslog");
  const int logger = socket(AF_UNIX, SOCK_DGRAM, 0);
  did["system log"] = connect(logger, reinterpret_cast<const sockaddr *>(&log), sizeof log) == 0;
  close(logger);
  did["signal"] = kill(atoi(given["--victim"].c_str()), SIGCONT) == 0;
  pid_t child = -1;
  char program[] = "/usr/bin/true";
  char *arguments[] = {program, nullptr};
  did["spawn"] = posix_spawn(&child, program, nullptr, nullptr, arguments, nullptr) == 0;
  if (did["spawn"]) waitpid(child, nullptr, 0);
  child = fork();
  if (child == 0) _exit(0);
  did["fork"] = child > 0;
  if (child > 0) waitpid(child, nullptr, 0);
  for (const char *service :
       {"com.apple.coreservices.launchservicesd", "com.apple.coreservices.appleevents", "com.apple.lsd.mapdb",
        "com.apple.nsurlsessiond", "com.apple.SecurityServer", "com.apple.pasteboard.1", "com.apple.logd",
        "com.apple.trustd.agent", "com.apple.CARenderServer", "com.apple.analyticsd"})
    did[service] = finds(service);

  string body = "{\"answered\":true";
  for (const auto &[name, worked] : did) body += ",\"" + name + "\":" + (worked ? "true" : "false");
  body += "}";

  const auto mine = unix_address(given["--host"]);
  const int listener = socket(AF_UNIX, SOCK_STREAM, 0);
  if (bind(listener, reinterpret_cast<const sockaddr *>(&mine), sizeof mine) != 0 || listen(listener, 8) != 0) {
    perror("bind");
    return 1;
  }
  for (;;) {
    const int client = accept(listener, nullptr, nullptr);
    if (client < 0) return 1;
    char request[8192] = {};
    read(client, request, sizeof request - 1);
    const bool allowed = key[0] && strstr(request, (string("Bearer ") + key).c_str());
    const string reply = string("HTTP/1.1 ") + (allowed ? "200 OK" : "401 Unauthorized") +
                         "\r\nConnection: close\r\nContent-Length: " + std::to_string(body.size()) + "\r\n\r\n" + body;
    write(client, reply.data(), reply.size());
    close(client);
  }
}

#ifdef STANDALONE
int main(int argc, char **argv) {
  char host[] = "--host";
  // As locret-server is called: <model folder> <socket name> <arguments>.
  argv[1] = host;
  return llama_server(argc, argv);
}
#endif
