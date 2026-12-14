#include <errno.h>
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/mman.h>
#include <time.h>
#include <unistd.h>
#ifdef __linux__
#include <seccomp.h>
#include <sys/prctl.h>
#elif defined(__APPLE__)
#include <sandbox.h>
#endif
#include "quickjs.h"

#define MAX_LINE (2 * 1024 * 1024)
#define MAX_RESPONSE (256 * 1024)
#define MAX_BYTECODE (512 * 1024)

typedef struct {
    char key[100];
    uint8_t *code;
    size_t size;
    long long used;
} CacheEntry;

static CacheEntry cache[128];
static int cache_size;
static int ttl_ms;
static long long deadline;
static char input[MAX_LINE];
static char stdin_buffer[8192];
static char stdout_buffer[8192];

static long long milliseconds(void) {
    struct timespec stamp;
    clock_gettime(CLOCK_MONOTONIC, &stamp);
    return (long long)stamp.tv_sec * 1000 + stamp.tv_nsec / 1000000;
}

static int interrupt(JSRuntime *runtime, void *opaque) {
    (void)runtime;
    (void)opaque;
    return milliseconds() >= deadline;
}

static int isolate(void) {
    struct rlimit core = {0, 0};
    struct rlimit memory = {256 * 1024 * 1024, 256 * 1024 * 1024};
    if (setrlimit(RLIMIT_CORE, &core) != 0) return -1;
#ifdef __linux__
    if (setrlimit(RLIMIT_AS, &memory) != 0 ||
        prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 ||
        prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0) return -1;
    scmp_filter_ctx rules = seccomp_init(SCMP_ACT_KILL_PROCESS);
    if (!rules) return -1;
    const char *allowed[] = {
        "brk", "munmap", "mremap", "madvise", "futex",
        "clock_gettime", "clock_gettime64", "gettimeofday", "getrandom", "read", "write",
        "poll", "ppoll", "ppoll_time64", "rt_sigreturn", "exit", "exit_group", "close"
    };
    for (size_t i = 0; i < sizeof(allowed) / sizeof(*allowed); ++i) {
        int syscall = seccomp_syscall_resolve_name(allowed[i]);
        if (syscall != __NR_SCMP_ERROR && seccomp_rule_add(rules, SCMP_ACT_ALLOW, syscall, 0) != 0) {
            seccomp_release(rules);
            return -1;
        }
    }
    const char *mappings[] = {"mmap", "mmap2", "mprotect"};
    for (size_t i = 0; i < sizeof(mappings) / sizeof(*mappings); ++i) {
        int syscall = seccomp_syscall_resolve_name(mappings[i]);
        if (syscall != __NR_SCMP_ERROR &&
            seccomp_rule_add(rules, SCMP_ACT_ALLOW, syscall, 1, SCMP_A2(SCMP_CMP_MASKED_EQ, PROT_EXEC, 0)) != 0) {
            seccomp_release(rules);
            return -1;
        }
    }
    int result = seccomp_load(rules);
    seccomp_release(rules);
    return result;
#elif defined(__APPLE__)
    (void)memory;
    char *error = NULL;
    int result = sandbox_init(kSBXProfilePureComputation, SANDBOX_NAMED, &error);
    if (error) {
        fprintf(stderr, "%s\n", error);
        sandbox_free_error(error);
    }
    return result;
#else
    (void)memory;
    return -1;
#endif
}

static void remove_entry(CacheEntry *entry) {
    free(entry->code);
    memset(entry, 0, sizeof(*entry));
}

static void expire(const char *prefix) {
    long long cutoff = milliseconds() - ttl_ms;
    size_t length = prefix ? strlen(prefix) : 0;
    for (int i = 0; i < cache_size; ++i) {
        CacheEntry *entry = &cache[i];
        if (entry->code && (entry->used <= cutoff ||
            (prefix && !strncmp(entry->key, prefix, length) && entry->key[length] == ':'))) {
            remove_entry(entry);
        }
    }
}

static CacheEntry *lookup(const char *key) {
    for (int i = 0; i < cache_size; ++i) {
        if (cache[i].code && !strcmp(cache[i].key, key)) {
            cache[i].used = milliseconds();
            return &cache[i];
        }
    }
    return NULL;
}

static void remember(JSContext *ctx, const char *key, JSValue compiled) {
    if (!key || !*key || strlen(key) >= sizeof(cache[0].key)) return;
    size_t size;
    uint8_t *bytecode = JS_WriteObject(ctx, &size, compiled, JS_WRITE_OBJ_BYTECODE);
    if (!bytecode) return;
    if (size <= MAX_BYTECODE) {
        uint8_t *copy = malloc(size);
        if (copy) {
            memcpy(copy, bytecode, size);
            CacheEntry *target = &cache[0];
            for (int i = 1; i < cache_size; ++i) {
                if (cache[i].used < target->used) target = &cache[i];
            }
            remove_entry(target);
            target->code = copy;
            target->size = size;
            target->used = milliseconds();
            strcpy(target->key, key);
        }
    }
    js_free(ctx, bytecode);
}

static JSValue broker(JSContext *ctx, JSValueConst self, int argc, JSValueConst *argv) {
    (void)self;
    if (argc != 1 || !JS_IsString(argv[0])) return JS_ThrowTypeError(ctx, "Invalid capability call");
    size_t length;
    const char *request = JS_ToCStringLen(ctx, &length, argv[0]);
    if (!request) return JS_EXCEPTION;
    if (length > 65536) {
        JS_FreeCString(ctx, request);
        return JS_ThrowRangeError(ctx, "Capability request exceeds 64 KiB");
    }
    printf("{\"call\":%s}\n", request);
    JS_FreeCString(ctx, request);
    if (!fgets(input, sizeof(input), stdin) || !strchr(input, '\n'))
        return JS_ThrowInternalError(ctx, "Storage broker unavailable");
    return JS_NewString(ctx, input);
}

static JSValue settle(JSContext *ctx, JSValue value) {
    if (!JS_IsObject(value) || (int)JS_PromiseState(ctx, value) < 0) return value;
    JSRuntime *runtime = JS_GetRuntime(ctx);
    while (JS_PromiseState(ctx, value) == JS_PROMISE_PENDING) {
        JSContext *job_ctx;
        int result = JS_ExecutePendingJob(runtime, &job_ctx);
        if (result <= 0 || interrupt(runtime, NULL)) {
            JS_FreeValue(ctx, value);
            if (result < 0) return JS_EXCEPTION;
            return JS_ThrowInternalError(ctx, "Handler promise did not settle");
        }
    }
    JSValue outcome = JS_PromiseResult(ctx, value);
    int rejected = JS_PromiseState(ctx, value) == JS_PROMISE_REJECTED;
    JS_FreeValue(ctx, value);
    return rejected ? JS_Throw(ctx, outcome) : outcome;
}

static void failure(JSContext *ctx, const char *code) {
    JSValue error = JS_GetException(ctx);
    size_t length = 0;
    const char *detail = JS_ToCStringLen(ctx, &length, error);
    printf("{\"error\":\"%s\",\"detail\":\"", code);
    if (detail) {
        for (size_t i = 0; i < length && i < 400; i++) {
            unsigned char ch = detail[i];
            if (ch == '"' || ch == '\\') putchar('\\');
            putchar(ch >= 32 && ch < 127 ? ch : ' ');
        }
        JS_FreeCString(ctx, detail);
    }
    puts("\"}");
    JS_FreeValue(ctx, error);
}

static const char setup[] =
    "(native => {"
    " const stringify = JSON.stringify, parse = JSON.parse, Failure = Error;"
    " const call = (op, fields) => {"
    "   const reply = parse(native(stringify({op, ...fields})));"
    "   if (!reply.ok) throw new Failure(reply.error);"
    "   return reply.result;"
    " };"
    " const db = Object.freeze({"
    "   query: (sql, params=[]) => call('query', {sql, params}),"
    "   execute: (sql, params=[]) => call('execute', {sql, params}),"
    "   transaction: statements => call('transaction', {statements})"
    " });"
    " globalThis.console = Object.freeze({log: (...args) => call('log', {args}),"
    "    warn: (...args) => call('log', {args}), error: (...args) => call('log', {args})});"
    " return db;"
    "})";

static void run(JSContext *ctx, JSValue command, const char *op, const char *key) {
    JSValue compiled = JS_UNDEFINED, evaluated = JS_UNDEFINED, exports = JS_UNDEFINED;
    JSValue handlers = JS_UNDEFINED, handler = JS_UNDEFINED, request = JS_UNDEFINED;
    JSValue bootstrap = JS_UNDEFINED, native = JS_UNDEFINED, db = JS_UNDEFINED;
    JSValue result = JS_UNDEFINED, json = JS_UNDEFINED;
    const char *name = !strcmp(op, "validate") ? "invalid_backend" : "backend_failure";
    CacheEntry *entry = *key ? lookup(key) : NULL;
    if (entry) {
        compiled = JS_ReadObject(ctx, entry->code, entry->size, JS_READ_OBJ_BYTECODE);
        if (!JS_IsException(compiled) && JS_ResolveModule(ctx, compiled) < 0) goto failed;
    } else {
        JSValue script = JS_GetPropertyStr(ctx, command, "source");
        size_t length;
        const char *source = JS_ToCStringLen(ctx, &length, script);
        if (source) {
            compiled = JS_Eval(ctx, source, length, "api.js", JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
            JS_FreeCString(ctx, source);
        }
        JS_FreeValue(ctx, script);
    }
    if (JS_IsException(compiled) || JS_VALUE_GET_TAG(compiled) != JS_TAG_MODULE) goto failed;
    bootstrap = JS_Eval(ctx, setup, sizeof(setup) - 1, "<bootstrap>", JS_EVAL_TYPE_GLOBAL);
    native = JS_NewCFunction(ctx, broker, "capability", 1);
    db = JS_Call(ctx, bootstrap, JS_UNDEFINED, 1, &native);
    if (JS_IsException(db)) goto failed;
    JSModuleDef *module = JS_VALUE_GET_PTR(compiled);
    if (!entry && *key) remember(ctx, key, compiled);
    evaluated = settle(ctx, JS_EvalFunction(ctx, JS_DupValue(ctx, compiled)));
    if (JS_IsException(evaluated)) goto failed;
    exports = JS_GetModuleNamespace(ctx, module);
    handlers = JS_GetPropertyStr(ctx, exports, "default");
    if (!JS_IsObject(handlers)) {
        JS_ThrowTypeError(ctx, "api.js must export a default handler object");
        goto failed;
    }
    if (!strcmp(op, "validate")) {
        puts("{\"ok\":true}");
        goto done;
    }
    JSValue route = JS_GetPropertyStr(ctx, command, "route");
    JSAtom atom = JS_ValueToAtom(ctx, route);
    JS_FreeValue(ctx, route);
    JSPropertyDescriptor descriptor;
    int found = JS_GetOwnProperty(ctx, &descriptor, handlers, atom);
    JS_FreeAtom(ctx, atom);
    if (found < 0) goto failed;
    if (found > 0) {
        handler = descriptor.value;
        JS_FreeValue(ctx, descriptor.getter);
        JS_FreeValue(ctx, descriptor.setter);
    }
    if (!JS_IsFunction(ctx, handler)) {
        puts("{\"missing\":true}");
        goto done;
    }
    request = JS_GetPropertyStr(ctx, command, "request");
    JSValue has_storage = JS_GetPropertyStr(ctx, command, "storage");
    if (JS_ToBool(ctx, has_storage)) JS_SetPropertyStr(ctx, request, "db", JS_DupValue(ctx, db));
    JS_FreeValue(ctx, has_storage);
    result = settle(ctx, JS_Call(ctx, handler, JS_UNDEFINED, 1, &request));
    if (JS_IsException(result)) goto failed;
    json = JS_JSONStringify(ctx, result, JS_UNDEFINED, JS_UNDEFINED);
    if (JS_IsException(json)) goto failed;
    if (JS_IsUndefined(json)) {
        puts("{\"result\":null}");
        goto done;
    }
    size_t size;
    const char *response = JS_ToCStringLen(ctx, &size, json);
    if (!response) goto failed;
    if (size > MAX_RESPONSE) {
        JS_FreeCString(ctx, response);
        JS_ThrowRangeError(ctx, "Backend response exceeds 256 KiB");
        goto failed;
    }
    printf("{\"result\":%s}\n", response);
    JS_FreeCString(ctx, response);
    goto done;
failed:
    failure(ctx, interrupt(JS_GetRuntime(ctx), NULL) ? "backend_timeout" : name);
done:
    JS_FreeValue(ctx, compiled);
    JS_FreeValue(ctx, evaluated);
    JS_FreeValue(ctx, exports);
    JS_FreeValue(ctx, handlers);
    JS_FreeValue(ctx, handler);
    JS_FreeValue(ctx, request);
    JS_FreeValue(ctx, bootstrap);
    JS_FreeValue(ctx, native);
    JS_FreeValue(ctx, db);
    JS_FreeValue(ctx, result);
    JS_FreeValue(ctx, json);
}

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    cache_size = atoi(argv[1]);
    ttl_ms = atoi(argv[2]);
    if (cache_size < 1 || cache_size > 128 || ttl_ms < 1000) return 2;
    setvbuf(stdin, stdin_buffer, _IOFBF, sizeof(stdin_buffer));
    setvbuf(stdout, stdout_buffer, _IOLBF, sizeof(stdout_buffer));
    if (setenv("TZ", "UTC0", 1) != 0) return 3;
    tzset();
    if (isolate() != 0) {
        fputs("QuickHost worker could not enter its OS sandbox\n", stderr);
        return 3;
    }
    puts("{\"ready\":true}");
    struct pollfd channel = {STDIN_FILENO, POLLIN, 0};
    while (1) {
        int ready = poll(&channel, 1, 1000);
        expire(NULL);
        if (ready < 0 && errno == EINTR) continue;
        if (ready < 0) break;
        if (ready == 0) continue;
        if (!fgets(input, sizeof(input), stdin) || !strchr(input, '\n')) break;
        deadline = milliseconds() + 650;
        JSRuntime *runtime = JS_NewRuntime();
        if (!runtime) return 4;
        JS_SetMemoryLimit(runtime, 16 * 1024 * 1024);
        JS_SetMaxStackSize(runtime, 256 * 1024);
        JS_SetInterruptHandler(runtime, interrupt, NULL);
        JSContext *ctx = JS_NewContext(runtime);
        if (!ctx) return 4;
        JSValue command = JS_ParseJSON(ctx, input, strlen(input), "<request>");
        JSValue operation = JS_GetPropertyStr(ctx, command, "op");
        JSValue cache_key = JS_GetPropertyStr(ctx, command, "key");
        const char *op = JS_ToCString(ctx, operation);
        const char *key = JS_ToCString(ctx, cache_key);
        if (op && key && !strcmp(op, "invalidate")) {
            expire(key);
            puts("{\"ok\":true}");
        } else if (op && key && (!strcmp(op, "run") || !strcmp(op, "validate"))) {
            run(ctx, command, op, key);
        } else {
            puts("{\"error\":\"protocol\"}");
        }
        if (key) JS_FreeCString(ctx, key);
        if (op) JS_FreeCString(ctx, op);
        JS_FreeValue(ctx, cache_key);
        JS_FreeValue(ctx, operation);
        JS_FreeValue(ctx, command);
        JS_FreeContext(ctx);
        JS_FreeRuntime(runtime);
    }
    for (int i = 0; i < cache_size; ++i) remove_entry(&cache[i]);
    return 0;
}
