package com.example.othello.analysis.edax;

/** JNI signature-compatible adapter for the Edax library built by Reversi Review Overlay. */
public final class NativeEdax {
    private static final boolean AVAILABLE;
    static {
        boolean loaded;
        try { System.loadLibrary("edax_jni"); loaded = true; }
        catch (LinkageError e) { loaded = false; }
        AVAILABLE = loaded;
    }
    public static boolean available() { return AVAILABLE; }
    public native int[] nativeAnalyze(long player, long opponent, int side, int level,
        int timePerCandidateMs, int threadCount, String evalPath, String bookPath, long requestId);
    public native void nativeCancel(long requestId);
    public native String nativeValidateEvaluationData(String path);
    public native String nativeValidateBook(String path);
}
