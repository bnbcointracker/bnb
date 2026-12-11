// Debug utilities
// Logging is silent unless explicitly enabled with ?debug in the URL or by
// setting localStorage bnb_debug = "1". Other files gate on window.__BNB_DEBUG.
(function () {
    var enabled = false;
    try {
        enabled = /[?&]debug\b/.test(window.location.search) ||
            window.localStorage.getItem('bnb_debug') === '1';
    } catch (e) {
        enabled = false;
    }
    window.__BNB_DEBUG = enabled;
})();

function bnbDebugLog() {
    if (window.__BNB_DEBUG && window.console) console.log.apply(console, arguments);
}

function initializeMessageDebugging() {
    // Debug Firebase Authentication
    firebase.auth().onAuthStateChanged((user) => {
        bnbDebugLog('[Debug] Auth state changed:', user ? 'User logged in' : 'User not logged in');
        if (user) {
            bnbDebugLog('[Debug] User ID:', user.uid);
        }
    });
    // Debug message container
    const messageContainer = document.getElementById('message-conversation-container');
    if (messageContainer && window.__BNB_DEBUG) {
        bnbDebugLog('[Debug] Message container found');
        // Watch for changes in the container
        const observer = new MutationObserver((mutations) => {
            mutations.forEach((mutation) => {
                bnbDebugLog('[Debug] Message container changed:', mutation.type);
                bnbDebugLog('[Debug] Current message count:', messageContainer.children.length);
            });
        });
        observer.observe(messageContainer, { childList: true, subtree: true });
    }
    // Debug Firebase Database connection
    const connectedRef = firebase.database().ref(".info/connected");
    connectedRef.on("value", (snap) => {
        bnbDebugLog('[Debug] Firebase connection state:', snap.val());
    });
}
// Initialize debugging when the page loads
document.addEventListener('DOMContentLoaded', () => {
    bnbDebugLog('[Debug] Page loaded, initializing debugging...');
    setTimeout(initializeMessageDebugging, 1000); // Wait for Firebase to initialize
});
