// swift-tools-version: 6.0
import PackageDescription

// A local hearing server for the OpenAI transcription shape (POST multipart `file` and `model`, answer {text}) that
// tool:say-it-to-my-ai-and-hear-the-answer's read-data/talk.json `hear` block speaks, answered by Parakeet on the
// Apple Neural Engine through FluidAudio (Apache-2.0, https://github.com/FluidInference/FluidAudio), pinned to the
// release that Glide (MIT, https://github.com/wrong-nebula/glide, commit bfecd2eb9fdfb665f476af2eb91fb63033ca032e)
// was measured with in run 1797531100-93735185869000-workflow_adopt-a-named-tool-or-repository.
let package = Package(
    name: "hear-on-the-neural-engine",
    platforms: [.macOS(.v14)],
    dependencies: [
        .package(url: "https://github.com/FluidInference/FluidAudio.git", exact: "0.18.7"),
    ],
    targets: [
        .executableTarget(
            name: "hear-on-the-neural-engine",
            dependencies: [.product(name: "FluidAudio", package: "FluidAudio")]
        ),
    ]
)
