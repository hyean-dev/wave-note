package io.github.hyeandev.wavenote;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;

import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.IntentSenderRequest;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.auth.api.identity.AuthorizationRequest;
import com.google.android.gms.auth.api.identity.AuthorizationResult;
import com.google.android.gms.auth.api.identity.Identity;
import com.google.android.gms.common.api.ApiException;
import com.google.android.gms.common.api.Scope;

import java.io.File;
import java.io.FileOutputStream;
import java.util.Collections;

/**
 * Google Drive sign-in for the phone app. Google does not allow its sign-in page inside the app's web view,
 * so the native Google account picker (Play services) hands back an access token for the Drive scope.
 * Once granted, authorize() returns a fresh token silently, so the web page just calls it again when
 * a token runs out.
 */
@CapacitorPlugin(name = "WaveAuth")
public class WaveAuthPlugin extends Plugin {
    private static final String DRIVE = "https://www.googleapis.com/auth/drive";
    private ActivityResultLauncher<IntentSenderRequest> launcher;
    private PluginCall pending;
    private JSObject shared;

    @Override
    public void load() {
        launcher = getActivity().registerForActivityResult(new ActivityResultContracts.StartIntentSenderForResult(), (res) -> {
            PluginCall call = pending; pending = null;
            if (call == null) return;
            if (res.getResultCode() != Activity.RESULT_OK) { call.reject("CANCELLED", "로그인을 취소했어요"); return; }
            try {
                AuthorizationResult r = Identity.getAuthorizationClient(getActivity()).getAuthorizationResultFromIntent(res.getData());
                resolveToken(call, r);
            } catch (ApiException e) {
                call.reject("AUTH_FAILED", "구글 로그인 실패 (" + e.getStatusCode() + ")");
            }
        });
        Intent start = getActivity().getIntent();
        // reopening from the recent apps list repeats the old intent: not a new share
        if (start != null && (start.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0) keepShared(start);
    }

    /** text sent with another app's Share button */
    private void keepShared(Intent i) {
        if (!Intent.ACTION_SEND.equals(i.getAction())) return;
        CharSequence text = i.getCharSequenceExtra(Intent.EXTRA_TEXT);
        if (text == null || text.length() == 0) return;
        JSObject o = new JSObject();
        o.put("text", text.toString());
        String title = i.getStringExtra(Intent.EXTRA_SUBJECT);
        if (title != null) o.put("title", title);
        shared = o;
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        keepShared(intent);
        if (shared != null) getBridge().triggerWindowJSEvent("waveShared");
    }

    @PluginMethod
    public void takeShared(PluginCall call) {
        JSObject o = shared; shared = null;
        call.resolve(o == null ? new JSObject() : o);
    }

    private void resolveToken(PluginCall call, AuthorizationResult r) {
        String token = r.getAccessToken();
        if (token == null) { call.reject("NO_TOKEN", "토큰을 받지 못했어요"); return; }
        JSObject o = new JSObject();
        o.put("accessToken", token);
        call.resolve(o);
    }

    @PluginMethod
    public void authorize(PluginCall call) {
        boolean interactive = call.getBoolean("interactive", true);
        AuthorizationRequest req = AuthorizationRequest.builder()
                .setRequestedScopes(Collections.singletonList(new Scope(DRIVE)))
                .build();
        Identity.getAuthorizationClient(getActivity()).authorize(req)
                .addOnSuccessListener((r) -> {
                    if (r.hasResolution()) {
                        if (!interactive || r.getPendingIntent() == null) { call.reject("NEEDS_UI", "로그인이 필요해요"); return; }
                        if (pending != null) { call.reject("BUSY", "로그인 창이 이미 열려 있어요"); return; }
                        pending = call;
                        launcher.launch(new IntentSenderRequest.Builder(r.getPendingIntent().getIntentSender()).build());
                    } else {
                        resolveToken(call, r);
                    }
                })
                .addOnFailureListener((e) -> {
                    String code = (e instanceof ApiException) ? String.valueOf(((ApiException) e).getStatusCode()) : e.getClass().getSimpleName();
                    call.reject("AUTH_FAILED", "구글 로그인 실패 (" + code + "): " + e.getMessage());
                });
    }

    /** open a web address in the phone's browser */
    @PluginMethod
    public void openUrl(PluginCall call) {
        String url = call.getString("url", "");
        if (!(url.startsWith("https://") || url.startsWith("http://") || url.startsWith("mailto:"))) { call.reject("BAD_URL"); return; }
        try {
            Intent i = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(i);
            call.resolve();
        } catch (Exception e) { call.reject("OPEN_FAILED", e.getMessage()); }
    }

    /** hand file bytes (base64) to another app (PDF → Wave PDF etc.) */
    @PluginMethod
    public void openFile(PluginCall call) {
        String name = call.getString("name", "file");
        String mime = call.getString("mime", "*/*");
        String b64 = call.getString("data", "");
        try {
            File dir = new File(getContext().getCacheDir(), "open");
            dir.mkdirs();
            File f = new File(dir, name.replaceAll("[\\\\/:*?\"<>|]", "_"));
            try (FileOutputStream out = new FileOutputStream(f)) { out.write(android.util.Base64.decode(b64, android.util.Base64.DEFAULT)); }
            Uri uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
            Intent i = new Intent(Intent.ACTION_VIEW);
            i.setDataAndType(uri, mime);
            i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(Intent.createChooser(i, name).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            call.resolve();
        } catch (Exception e) { call.reject("OPEN_FAILED", e.getMessage()); }
    }
}
