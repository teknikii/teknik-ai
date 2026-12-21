// Teknik Core on Android: starts Node.js in the calling thread (CoreService.kt, process :core). Node can start only
// once per process; CoreService ends the process when Node returns. Node's stdout and stderr go to the Android log
// (tag TeknikCore) and to a log file the app shows when Teknik Core stops unexpectedly.
// desktop/scripts/android-setup.mjs puts the JNI name of CoreService.startNode for the app's package in place of
// the placeholder below.
#include <jni.h>
#include <android/log.h>
#include <pthread.h>
#include <unistd.h>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <vector>
#include "node.h"

namespace {
int pipe_fds[2] = {-1, -1};
FILE* log_file = nullptr;

void* pump(void*) {
  char buf[2048];
  ssize_t n;
  while ((n = read(pipe_fds[0], buf, sizeof buf - 1)) > 0) {
    buf[n] = 0;
    __android_log_write(ANDROID_LOG_INFO, "TeknikCore", buf);
    if (log_file != nullptr) {
      fwrite(buf, 1, static_cast<size_t>(n), log_file);
      fflush(log_file);
    }
  }
  return nullptr;
}

void redirect(const char* log_path) {
  setvbuf(stdout, nullptr, _IOLBF, 0);
  setvbuf(stderr, nullptr, _IONBF, 0);
  if (log_path != nullptr && log_path[0] != 0) log_file = fopen(log_path, "w");
  if (pipe(pipe_fds) != 0) return;
  dup2(pipe_fds[1], STDOUT_FILENO);
  dup2(pipe_fds[1], STDERR_FILENO);
  pthread_t t;
  if (pthread_create(&t, nullptr, pump, nullptr) == 0) pthread_detach(t);
}
}  // namespace

extern "C" JNIEXPORT jint JNICALL __JNI_START__(JNIEnv* env, jobject /* service */, jobjectArray args, jstring log_path) {
  const char* lp = log_path != nullptr ? env->GetStringUTFChars(log_path, nullptr) : nullptr;
  redirect(lp);
  if (lp != nullptr) env->ReleaseStringUTFChars(log_path, lp);

  // node::Start wants every argument in one block of memory (libuv reuses it for the process title).
  const jsize argc = env->GetArrayLength(args);
  std::vector<std::string> parts;
  size_t total = 0;
  for (jsize i = 0; i < argc; i++) {
    auto s = static_cast<jstring>(env->GetObjectArrayElement(args, i));
    const char* c = env->GetStringUTFChars(s, nullptr);
    parts.emplace_back(c);
    total += parts.back().size() + 1;
    env->ReleaseStringUTFChars(s, c);
    env->DeleteLocalRef(s);
  }
  char* block = static_cast<char*>(calloc(total, 1)); // kept for the life of the process, as Node expects
  std::vector<char*> argv(static_cast<size_t>(argc) + 1, nullptr);
  char* at = block;
  for (jsize i = 0; i < argc; i++) {
    const std::string& p = parts[static_cast<size_t>(i)];
    memcpy(at, p.c_str(), p.size() + 1);
    argv[static_cast<size_t>(i)] = at;
    at += p.size() + 1;
  }
  return static_cast<jint>(node::Start(static_cast<int>(argc), argv.data()));
}
