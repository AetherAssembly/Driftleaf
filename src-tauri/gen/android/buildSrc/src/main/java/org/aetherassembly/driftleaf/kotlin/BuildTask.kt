import java.io.File
import org.apache.tools.ant.taskdefs.condition.Os
import org.gradle.api.DefaultTask
import org.gradle.api.GradleException
import org.gradle.api.logging.LogLevel
import org.gradle.api.tasks.Input
import org.gradle.api.tasks.TaskAction
import javax.inject.Inject
import org.gradle.process.ExecOperations

abstract class BuildTask : DefaultTask() {
    @get:Inject
    abstract val execOperations: ExecOperations

    @Input
    var rootDirRel: String? = null
    @Input
    var projectDir: String? = null
    @Input
    var target: String? = null
    @Input
    var release: Boolean? = null

    @TaskAction
    fun assemble() {
        val executable = """npm""";
        try {
            runTauriCli(executable)
        } catch (e: Exception) {
            if (Os.isFamily(Os.FAMILY_WINDOWS)) {
                // Try different Windows-specific extensions
                val fallbacks = listOf(
                    "$executable.exe",
                    "$executable.cmd",
                    "$executable.bat",
                )

                var lastException: Exception = e
                for (fallback in fallbacks) {
                    try {
                        runTauriCli(fallback)
                        return
                    } catch (fallbackException: Exception) {
                        lastException = fallbackException
                    }
                }
                throw lastException
            } else {
                throw e;
            }
        }
    }

    fun runTauriCli(executable: String) {
        val rootDirRel = rootDirRel ?: throw GradleException("rootDirRel cannot be null")
        val target = target ?: throw GradleException("target cannot be null")
        val release = release ?: throw GradleException("release cannot be null")
        val args = listOf("run", "--", "tauri", "android", "android-studio-script");

        execOperations.exec {
            workingDir(File(projectDir, rootDirRel))
            executable(executable)
            args(args)
            if (logger.isEnabled(LogLevel.DEBUG)) {
                args("-vv")
            } else if (logger.isEnabled(LogLevel.INFO)) {
                args("-v")
            }
            if (release) {
                args("--release")
            }
            args(listOf("--target", target))
            ndkToolchainEnv(target).forEach { (name, value) ->
                if (System.getenv(name).isNullOrEmpty()) environment(name, value)
            }
        }.assertNormalExitValue()
    }

    // `tauri android dev` and `tauri android build` hand Gradle the NDK compiler and linker
    // for each Rust target. Android Studio runs this task on its own, without them, and
    // Cargo then falls back to the host's `cc`, which cannot link Android code ("linking
    // with `cc` failed ... cannot find -landroid"). Fill in whatever is missing from the
    // NDK that NDK_HOME (or ANDROID_NDK_HOME) names, or else the newest one in the SDK.
    private fun ndkToolchainEnv(target: String): Map<String, String> {
        val (triple, clangPrefix) = when (target) {
            "aarch64" -> "aarch64-linux-android" to "aarch64-linux-android"
            "armv7" -> "armv7-linux-androideabi" to "armv7a-linux-androideabi"
            "i686" -> "i686-linux-android" to "i686-linux-android"
            "x86_64" -> "x86_64-linux-android" to "x86_64-linux-android"
            else -> return emptyMap()
        }
        val ndk = findNdk() ?: return emptyMap()
        val host = when {
            Os.isFamily(Os.FAMILY_MAC) -> "darwin-x86_64"
            Os.isFamily(Os.FAMILY_WINDOWS) -> "windows-x86_64"
            else -> "linux-x86_64"
        }
        val bin = File(ndk, "toolchains/llvm/prebuilt/$host/bin")
        val suffix = if (Os.isFamily(Os.FAMILY_WINDOWS)) ".cmd" else ""
        val clang = File(bin, "${clangPrefix}${MIN_SDK}-clang$suffix")
        if (!clang.exists()) return emptyMap()
        val ar = File(bin, "llvm-ar" + if (Os.isFamily(Os.FAMILY_WINDOWS)) ".exe" else "")
        val envTriple = triple.replace('-', '_')
        return mapOf(
            "CARGO_TARGET_${envTriple.uppercase()}_LINKER" to clang.path,
            "CC_$envTriple" to clang.path,
            "CXX_$envTriple" to "${bin.path}/${clangPrefix}${MIN_SDK}-clang++$suffix",
            "AR_$envTriple" to ar.path,
        )
    }

    private fun findNdk(): File? {
        listOf("NDK_HOME", "ANDROID_NDK_HOME", "ANDROID_NDK_ROOT").forEach { name ->
            System.getenv(name)?.takeIf { it.isNotEmpty() }?.let { return File(it) }
        }
        val sdk = System.getenv("ANDROID_HOME")?.takeIf { it.isNotEmpty() }
            ?: System.getenv("ANDROID_SDK_ROOT")?.takeIf { it.isNotEmpty() }
            ?: localSdkDir()
            ?: return null
        return File(sdk, "ndk").listFiles()
            ?.filter { it.isDirectory }
            ?.maxByOrNull { dir -> dir.name.split('.').map { it.toIntOrNull() ?: 0 }.fold(0L) { acc, n -> acc * 100000 + n } }
    }

    private fun localSdkDir(): String? {
        // projectDir is the app module; local.properties sits in the Gradle root above it.
        val file = File(File(projectDir ?: return null).parentFile, "local.properties")
        if (!file.exists()) return null
        val props = java.util.Properties()
        file.inputStream().use { props.load(it) }
        return props.getProperty("sdk.dir")
    }

    private companion object {
        // Keep in step with minSdk in app/build.gradle.kts.
        const val MIN_SDK = 24
    }
}